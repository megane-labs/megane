//! Python bindings: `mace_rs._mace_rs`.
use mace_runtime::{find_model, generic, models, neighbor};
use pyo3::buffer::PyBuffer;
use pyo3::exceptions::{PyKeyError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::PyDict;

fn vec3(py: Python<'_>, obj: &Bound<'_, PyAny>, what: &str) -> PyResult<Vec<[f64; 3]>> {
    let buf: PyBuffer<f64> = PyBuffer::get(obj)?;
    let v = buf.to_vec(py)?;
    if v.len() % 3 != 0 {
        return Err(PyValueError::new_err(format!(
            "{what} must have shape (n, 3)"
        )));
    }
    Ok(v.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect())
}

fn cell3(c: Vec<f64>) -> PyResult<[[f64; 3]; 3]> {
    if c.len() != 9 {
        return Err(PyValueError::new_err("cell must have 9 entries"));
    }
    Ok([[c[0], c[1], c[2]], [c[3], c[4], c[5]], [c[6], c[7], c[8]]])
}

/// Names of the models compiled into this build.
#[pyfunction]
fn available_models() -> Vec<&'static str> {
    models::ALL.iter().map(|m| m.name).collect()
}

/// Directed edges `(sender, receiver, unit_shifts)` as flat lists.
#[pyfunction]
fn neighbor_list(
    py: Python<'_>,
    positions: &Bound<'_, PyAny>,
    cell: Vec<f64>,
    pbc: [bool; 3],
    cutoff: f64,
) -> PyResult<(Vec<u32>, Vec<u32>, Vec<i32>)> {
    let pos = vec3(py, positions, "positions")?;
    let e = neighbor::build(&pos, &cell3(cell)?, pbc, cutoff);
    Ok((
        e.sender,
        e.receiver,
        e.unit_shift.into_iter().flatten().collect(),
    ))
}

fn parse_dtype(dtype: &str) -> PyResult<mace_runtime::kern::Precision> {
    match dtype {
        "float64" | "f64" => Ok(mace_runtime::kern::Precision::F64),
        "float32" | "f32" => Ok(mace_runtime::kern::Precision::F32),
        _ => Err(PyValueError::new_err(format!(
            "dtype must be float64 or float32, got {dtype:?}"
        ))),
    }
}

fn output_dict(py: Python<'_>, out: mace_runtime::Output) -> PyResult<Bound<'_, PyDict>> {
    let d = PyDict::new(py);
    d.set_item("energy", out.energy)?;
    d.set_item("interaction_energy", out.interaction_energy)?;
    d.set_item("node_energy", out.node_energy)?;
    d.set_item(
        "forces",
        out.forces
            .map(|f| f.into_iter().flatten().collect::<Vec<f64>>()),
    )?;
    d.set_item("n_edges", out.n_edges)?;
    d.set_item("timings", out.timings)?;
    Ok(d)
}

#[pyclass(frozen)]
struct Model {
    entry: &'static mace_runtime::ModelEntry,
}

#[pymethods]
impl Model {
    #[new]
    fn new(name: &str) -> PyResult<Self> {
        find_model(name)
            .map(|entry| Model { entry })
            .ok_or_else(|| PyKeyError::new_err(format!("model {name:?} is not compiled in")))
    }
    #[getter]
    fn name(&self) -> &'static str {
        self.entry.name
    }
    #[getter]
    fn r_max(&self) -> f64 {
        self.entry.desc.r_max
    }
    #[getter]
    fn z_table(&self) -> Vec<u32> {
        self.entry.desc.z_table.to_vec()
    }

    /// Generic engine on an explicit graph: returns `(energy, node_energy)`.
    fn energy_graph(
        &self,
        py: Python<'_>,
        positions: &Bound<'_, PyAny>,
        species: Vec<usize>,
        sender: Vec<u32>,
        receiver: Vec<u32>,
        shifts: &Bound<'_, PyAny>,
    ) -> PyResult<(f64, Vec<f64>)> {
        let pos = vec3(py, positions, "positions")?;
        let sh = vec3(py, shifts, "shifts")?;
        if sender.len() != receiver.len() || sender.len() != sh.len() {
            return Err(PyValueError::new_err("edge arrays differ in length"));
        }
        let edges = neighbor::EdgeList {
            offsets: Vec::new(),
            sender,
            receiver,
            unit_shift: Vec::new(),
        };
        let d = self.entry.desc;
        let w = (self.entry.weights)();
        let f = py.detach(|| generic::forward(d, w, &pos, &species, &edges, &sh));
        Ok((f.energy, f.node_energy))
    }

    /// Neighbour list + the generated, model-specialised kernel. Same
    /// result dict as `compute_generic`, plus `timings` (seconds).
    #[pyo3(signature = (positions, numbers, cell, pbc, forces=true, threads=1, dtype="float64"))]
    #[allow(clippy::too_many_arguments)]
    fn compute<'py>(
        &self,
        py: Python<'py>,
        positions: &Bound<'py, PyAny>,
        numbers: Vec<u32>,
        cell: Vec<f64>,
        pbc: [bool; 3],
        forces: bool,
        threads: usize,
        dtype: &str,
    ) -> PyResult<Bound<'py, PyDict>> {
        let precision = parse_dtype(dtype)?;
        let pos = vec3(py, positions, "positions")?;
        let cell = cell3(cell)?;
        let out = py
            .detach(|| {
                mace_runtime::compute(
                    self.entry,
                    &mace_runtime::System {
                        positions: &pos,
                        numbers: &numbers,
                        cell,
                        pbc,
                    },
                    forces,
                    threads,
                    precision,
                )
            })
            .map_err(|e| PyValueError::new_err(e.to_string()))?;
        output_dict(py, out)
    }

    /// Full pipeline (Rust neighbour list + generic engine) as a dict with
    /// `energy`, `interaction_energy`, `node_energy`, `forces` (flat, or
    /// None) and `n_edges`.
    #[pyo3(signature = (positions, numbers, cell, pbc, forces=true))]
    fn compute_generic<'py>(
        &self,
        py: Python<'py>,
        positions: &Bound<'py, PyAny>,
        numbers: Vec<u32>,
        cell: Vec<f64>,
        pbc: [bool; 3],
        forces: bool,
    ) -> PyResult<Bound<'py, PyDict>> {
        let pos = vec3(py, positions, "positions")?;
        let cell = cell3(cell)?;
        let out = py
            .detach(|| {
                mace_runtime::compute_generic(
                    self.entry,
                    &mace_runtime::System {
                        positions: &pos,
                        numbers: &numbers,
                        cell,
                        pbc,
                    },
                    forces,
                )
            })
            .map_err(|e| PyValueError::new_err(e.to_string()))?;
        output_dict(py, out)
    }
}

/// A model plus a skin neighbour list kept between calls (for MD).
#[pyclass]
struct Session {
    entry: &'static mace_runtime::ModelEntry,
    cache: std::sync::Mutex<mace_runtime::verlet::NeighborCache>,
}

#[pymethods]
impl Session {
    #[new]
    #[pyo3(signature = (name, skin=1.0))]
    fn new(name: &str, skin: f64) -> PyResult<Self> {
        let entry = find_model(name)
            .ok_or_else(|| PyKeyError::new_err(format!("model {name:?} is not compiled in")))?;
        if !(skin >= 0.0) {
            return Err(PyValueError::new_err("skin must be >= 0"));
        }
        Ok(Session {
            entry,
            cache: std::sync::Mutex::new(mace_runtime::verlet::NeighborCache::new(skin)),
        })
    }
    #[getter]
    fn rebuilds(&self) -> usize {
        self.cache.lock().unwrap().rebuilds
    }
    #[getter]
    fn reuses(&self) -> usize {
        self.cache.lock().unwrap().reuses
    }
    #[pyo3(signature = (positions, numbers, cell, pbc, forces=true, threads=1, dtype="float64"))]
    #[allow(clippy::too_many_arguments)]
    fn compute<'py>(
        &self,
        py: Python<'py>,
        positions: &Bound<'py, PyAny>,
        numbers: Vec<u32>,
        cell: Vec<f64>,
        pbc: [bool; 3],
        forces: bool,
        threads: usize,
        dtype: &str,
    ) -> PyResult<Bound<'py, PyDict>> {
        let precision = parse_dtype(dtype)?;
        let pos = vec3(py, positions, "positions")?;
        let cell = cell3(cell)?;
        let entry = self.entry;
        let out = py
            .detach(|| {
                let mut cache = self.cache.lock().unwrap();
                mace_runtime::compute_cached(
                    entry,
                    &mace_runtime::System {
                        positions: &pos,
                        numbers: &numbers,
                        cell,
                        pbc,
                    },
                    forces,
                    threads,
                    precision,
                    &mut cache,
                )
            })
            .map_err(|e| PyValueError::new_err(e.to_string()))?;
        output_dict(py, out)
    }
}

#[pymodule]
fn _mace_rs(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(available_models, m)?)?;
    m.add_function(wrap_pyfunction!(neighbor_list, m)?)?;
    m.add_class::<Model>()?;
    m.add_class::<Session>()?;
    Ok(())
}
