# Platform Support

Megane ships in six distributions. They share the same Rust parser core (compiled to WASM and PyO3), but the host UI and the set of registered file types differ. This page is the single reference for **what works on which platform**, and it is descriptive of the current state — including known gaps.

## Terminology

The docs describe Megane along one axis: the **distribution** (host) you run it in. To keep names consistent everywhere:

- **Standalone web app** — the full viewer served by the `megane serve` command. `megane serve` is the CLI launcher and "the `megane serve` backend" is its FastAPI + WebSocket server; neither is a separate distribution, and Docker is just one way to run it. Do not call this host "CLI", "CLI server", or "Browser".
- **Jupyter widget**, **JupyterLab extension**, **VS Code extension** — the three embedded-in-a-host viewers. Microsoft's editor is written "VS Code"; our distribution is the "VS Code extension".
- **React component (npm)** — the `megane-viewer` package you embed in your own React (or, via the core renderer, non-React) app.
- **Python package** — the PyO3 parser API. No viewer.
- Viewer objects map to hosts: the `MolecularViewer` widget (Jupyter), the `MeganeViewer` React component (npm), and the shared `MoleculeRenderer` core renderer (framework-agnostic). `megane.view()` / `view_traj()` are convenience wrappers that return a `MolecularViewer`.

## Platforms

| Platform | Entry | What it is |
|---|---|---|
| **Standalone web app** | `src/index.tsx`, served by `megane serve` | Full-featured viewer with pipeline editor, drag-and-drop, file dialogs, and Web Worker parsing with on-demand frame streaming for large files. |
| **Jupyter widget** (anywidget) | `src/widget.ts` + `python/megane/widget.py` | Embedded viewer in a notebook cell, driven by Python (`MolecularViewer`). |
| **JupyterLab extension** (labextension) | `jupyterlab-megane/src/index.ts` | Document-style viewer launched from the JupyterLab file browser, with the same Web Worker parsing and on-demand frame streaming as the web app. |
| **VS Code extension** | `vscode-megane/webview/main.tsx` | Custom editor activated when a registered file type is opened in VS Code, with the same Web Worker parsing and on-demand frame streaming as the web app. |
| **React component (npm)** | `src/lib.ts`, package `megane-viewer` | Embeddable React components (`MeganeViewer`, `PipelineViewer`, `Viewport`) plus the framework-agnostic `MoleculeRenderer`. The same viewer as Standalone, minus the `megane serve` backend (no built-in WebSocket streaming). |
| **Python package** (PyO3) | `python/megane/parsers/` | Programmatic API for parsing files into Python objects. No viewer. |

## File-format support

Legend:

- **✓** — openable directly from the platform's native UI (file browser, drag-drop, customEditor, `LoadStructure`/`LoadTrajectory` node, etc.)
- **API** — parser exists and is reachable programmatically, but the platform does not expose a UI opener for this format
- **—** — not supported

### Structure formats

| Format | Extensions | Standalone | Jupyter widget | JupyterLab | VS Code | React (npm) | Python |
|---|---|:---:|:---:|:---:|:---:|:---:|:---:|
| PDB | `.pdb` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| GRO | `.gro` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| XYZ | `.xyz`, `.jxyz`, `.extxyz` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| MOL | `.mol` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| SDF | `.sdf` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| MOL2 | `.mol2` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| CIF | `.cif` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| mmCIF | `.mmcif` | ✓ | API | ✓ | ✓ | ✓ | API |
| LAMMPS data | `.data`, `.lammps`, `data.*`, `*.data.<n>` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| AMBER topology | `.prmtop` | ✓ | API | ✓ | ✓ | ✓ | API |
| ASE trajectory | `.traj` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| LAMMPS dump | `.lammpstrj`, `.dump`, `.trj`, `dump.*` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| XCrySDen | `.xsf`, `.axsf` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| CML | `.cml` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| VASP | `POSCAR`, `CONTCAR`, `XDATCAR`, `.vasp` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| Molden | `.molden` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| Chem3D XML | `.c3xml` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| Odyssey | `.xodydata`, `.odydata` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| CASTEP magres | `.magres` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| GAMESS output | `.gamess` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| CASTEP phonon | `.phonon` | ✓ | API | ✓ | ✓ | ✓ | ✓ |

The **React component (npm)** column reflects the bundled `MeganeViewer` / `PipelineViewer`, which open these formats through the same WASM parser as Standalone (`parseStructureFile`); the host app wires the upload/drag-drop callbacks. The `MoleculeRenderer` core renderer consumes already-parsed snapshots.

Note: ASE `.traj` is self-contained (elements, bonds, and all frames in one file) and is loaded via the **Load Structure** node, not Load Trajectory. It is listed here because it contains multi-frame trajectory data.

Note: **LAMMPS dump** (`.lammpstrj` / `.dump` / `.trj`) is also loaded via the **Load Structure** node as a self-contained multi-frame structure — frame 0 defines the topology and the remaining frames stream into playback, exactly like a multi-frame XYZ, including lazy streaming of large files in the web app, the JupyterLab extension and the VS Code extension. Because a dump carries no element symbols or masses, the integer per-atom `type` id is used as the atomic-number **proxy** for colouring/sizing (placeholder chemistry, not real elements), and bonds are inferred by distance. A dump can still be **attached onto a separately-loaded topology** (which supplies true elements) via the Load Trajectory node — see the Trajectory formats table below.

Note: **XCrySDen** (`.xsf` / `.axsf`) is one format with two shapes. A static
file carries a dimensionality keyword (`CRYSTAL`, `SLAB`, `POLYMER`, `MOLECULE`,
or `ATOMS`), an optional `PRIMVEC` lattice, and a `PRIMCOORD`/`ATOMS` block;
an animated `.axsf` opens with `ANIMSTEPS n` and repeats those blocks per step,
which Megane loads as a multi-frame structure — including **variable-cell**
animations, where each step's `PRIMVEC` animates the box. The first column of an
atom line may be an atomic number or an element symbol, and a negative number
(XCrySDen's ghost-atom convention) is read as its magnitude. The optional
per-atom **force** triple is exposed as a `force` vector channel, so the Vector
Overlay node can draw it with no format-specific wiring. `CONVVEC` is consumed
and discarded — `PRIMVEC` is the cell Megane draws — and
`BEGIN_BLOCK_DATAGRID_*` volumetric blocks are skipped; mapping those onto the
isosurface pipeline is a follow-up.
Note: **CML** (Chemical Markup Language) is the first XML format in the core.
The reader loads the **first `<molecule>` that carries atoms** — multi-molecule
files (several `<molecule>` elements under `<cml>` / `<list>`) are not yet
treated as frames. Coordinates are read in this order of preference:
`x3`/`y3`/`z3`, a packed `xyz3="x y z"`, `xFract`/`yFract`/`zFract` (converted
with the `<crystal>` cell parameters), and finally `x2`/`y2`, which is a **2D
depiction projected onto z = 0** so the file still opens — visibly flat, which
is the honest rendering of flat input. A `<bondArray>` supplies explicit
connectivity (including bond orders; aromatic collapses to 1, matching the MOL2
reader), and bonds are inferred by distance only when the file has none.
Fractional coordinates without a `<crystal>` cell are a clear error rather than
a silent misplacement. XML is read with `quick-xml`, a pull parser that performs
no DTD processing and no custom entity expansion, so an untrusted `.cml` cannot
mount an XXE or billion-laughs attack.
Note: **MOL2 unit cell.** A `@<TRIPOS>CRYSIN` record (the only cell record
the Tripos spec defines: `a b c alpha beta gamma space_grp setting`) is read
into the structure's cell on every host, so a periodic `.mol2` (Open Babel,
SYBYL, Materials Studio, MOF/zeolite converters) shows its box like a CIF or a
PDB `CRYST1`. Writers fill the record differently, and the reader accepts all
the common layouts: the space group and setting may be missing or symbolic
(`P1`, `P63/mmc`), the six numbers may be separated by whitespace, tabs or
commas, use exponent notation, or wrap onto a second line, and the section may
sit anywhere in the molecule (after `BOND`, or right after `MOLECULE` as some
tools write it); section headers are matched case-insensitively. Only the
first molecule's first `CRYSIN` is used. A record that cannot be read, or a
placeholder cell such as `0 0 0 90 90 90`, leaves the structure without a box
and adds a parser warning rather than failing the load. Cell vectors are never
written as a 3×3 matrix in MOL2, so no vector form is read.

Note: **PDB / CIF / mmCIF unit cell.** A cell is only shown when its
parameters describe one: positive lengths, angles strictly between 0° and 180°,
and a positive volume. Anything else (zero angles, for instance) leaves the
structure without a box and adds a parser warning; a CIF whose sites are
fractional then fails with that reason, since they cannot be placed. The PDB
format's placeholder for structures not determined by crystallography (NMR,
EM), `CRYST1 1.000 1.000 1.000 90.00 90.00 90.00 P 1`, and the same values in
an mmCIF `_cell`, mean "no cell" and are not shown as a 1 Å cube. A `CRYST1`
with zero lengths (VMD's way of writing "no cell") is read the same way.

Note: **MOL2 atom types and charges.** Tripos (SYBYL) types start with the
element symbol (`C.ar`, `N.am`, `Ca`, `Cl`), so the element is read from the
part before the first dot. Lowercase GAFF / GAFF2 types, which antechamber
writes (`ca`, `c3`, `os`, `hc`, `nh`), are force-field types rather than
symbols: their element is their first letter, except `cl` and `br`, so an
aromatic `ca` is carbon, not calcium. The per-atom partial charge column is kept
as the `charge` scalar channel when every atom has one and they are not all
zero.

Note: **LAMMPS** names files by a **leading** keyword as often as by an
extension — `read_data data.peptide`, `write_data data.final`,
`dump 1 all atom 100 dump.melt` — so a name that starts with `data.` opens as
LAMMPS data and one that starts with `dump.` as a LAMMPS dump, as if it ended in
`.data` / `.dump`. Numbered data files carry the keyword in the middle
(`write_data sample.data.${i}` → `sample.data.001`), so a name with `.data.`
after its first character and followed by a digit opens as LAMMPS data too; a
word there (`seed.data.ts`, `user.data.json`) is another program's file and is
left alone ([#957](https://github.com/megane-labs/megane/issues/957)). A name
that also ends in an extension Megane reads is that format instead (`dump.xyz`,
what LAMMPS's `dump xyz` style writes, is XYZ; `data.lammps` is LAMMPS data by
its extension; `sample.data.1.xyz` is XYZ). The rule is
`megane_core::formats::lammps_prefix_extension`, mirrored by `lammpsPrefixExt`
(`src/parsers/fileNames.ts`) and `lammps_prefix_ext`
(`python/megane/parsers/dispatch.py`) and pinned by one case table,
`tests/fixtures/lammps_prefix_names.json`; it covers Standalone drag-drop and the
Load Structure / Load Trajectory nodes (`dump.*` attaches onto a topology like
`.lammpstrj`), `.megane.json` companions, the Python API and `megane serve`, and
the default bond source (`data.*` uses the file's Bonds section). VS Code
(`customEditors` selectors `data.*` / `dump.*` / `?*.data.[0-9]*`) and
JupyterLab (an `IFileType.pattern` on the LAMMPS data / dump file types) open
these names by default, but they are common outside LAMMPS too (`data.json`,
`data.csv`, `dump.sql`, `results.data.1`): JupyterLab's pattern skips names ending in an extension
another file type claims, and on both hosts, when the name was all that made
Megane the default, the first 64 KiB are checked (`src/hosts/lammpsPrefixFiles.ts`:
a data file states `N atoms` or `xlo xhi` after its comment line, a dump opens
with an `ITEM:` line) and anything else is handed back to the editor that would
otherwise open it. The `.lammps` extension gets the same check on both hosts:
LAMMPS writes its log to `log.lammps` by default and input scripts are often
`in.lammps`, so a `.lammps` file that does not open with a data-file header goes
to the text editor. The header is read only as far as its lines open with a
number, since a log also prints `N atoms` once it has read a data file. The
Standalone file dialog cannot filter by a leading name either, so drag these
files onto the node (or switch the picker to "All Files"). Megane Builder offers
the same names from the JupyterLab file browser and the VS Code Explorer.

Note: **VASP** files are dispatched by **filename**, not only by extension: `POSCAR`, `CONTCAR`, and `XDATCAR` are conventionally written
with no extension at all. `src/parsers/fileNames.ts` maps those bare names (and
their common suffixed forms — `POSCAR.bak`, `CONTCAR_relaxed`, `XDATCAR-run2`)
onto the synthetic `.vasp` extension every other dispatch point already
understands, so drag-drop on Standalone, the JupyterLab file browser (via an
`IFileType.pattern`), and the VS Code `customEditors` selector (`POSCAR*` /
`CONTCAR*` / `XDATCAR*`) all open them. The **file dialog** filter is the one
place that cannot express an extensionless name — an HTML `accept` list only
takes extensions and MIME types — so the Standalone picker offers `.vasp` and
bare `POSCAR`/`CONTCAR`/`XDATCAR` files are opened by dragging them onto the
Load Structure node (or by switching the picker to "All Files"). An **XDATCAR** opens as a multi-frame
structure, exactly like a multi-frame XYZ; variable-cell runs (ISIF ≥ 3), which
re-emit the whole header before each configuration, animate the cell too. A
**VASP 4** file has no species-name line (species come from POTCAR); rather than
failing, the 1-based species index becomes the atomic-number **proxy** — the same
convention LAMMPS dump uses for its integer `type` ids — and every atom is
labelled `Type<N> (no species line)` so the substitution is visible in the viewer.
`Selective dynamics` flags are parsed and ignored, and a trailing velocity block
is skipped.

Note: **Molden** files are read for their geometry only. The `[Atoms]` block
becomes the structure, and its mandatory `(AU)` / `(Angs)` argument is honoured —
treating Bohr as Angstrom is a 1.889× error, so a file that omits the argument is
read as Angstrom (what every writer that omits it means). A `[GEOMETRIES] XYZ`
block is a concatenated multi-frame XYZ and is handed to the existing XYZ frame
reader, so an optimisation can be scrubbed on the timeline. `[GTO]` / `[MO]`
orbital coefficients and `[FREQ]` / `[FR-NORM-COORD]` normal modes are
deliberately skipped: evaluating orbitals onto a grid and animating vibrational
modes are separate features, and the latter should share one format-agnostic
node with CASTEP `.phonon`. Every unrecognised `[...]` section is skipped
tolerantly — writers emit many vendor-specific blocks and the parser never fails
on one it does not know.
Note: **Chem3D XML** (`.c3xml`) reads `<n>` (node) elements for their
`Element` and `Position` and `<b>` (bond) elements for explicit connectivity and
orders, so no distance inference is needed for genuine 3D input. The schema is
only loosely documented, so the reader is permissive: it accepts the long
spellings (`<node>` / `<bond>` with `Begin` / `End`) some exports use, `Element`
may be an atomic **number or a symbol**, and a node with no `Element` defaults to
carbon — the CDXML convention. Chem3D's **native** export (root
`<C3XML version="…">`, the dialect Chem3D 10+ actually writes) is also read:
atoms are `<atom symbol="C" cartCoords="x y z">` elements and bonds are
`<bond bondAtom1 bondAtom2 bondOrder>` elements. A **2D-only drawing** (`p="x y"` instead of
`Position`) is projected onto z = 0 so the file still opens, matching the CML
reader's decision, and bonds are deliberately **not** inferred for it because
projected 2D distances are meaningless. The binary `.cdx` and general `.cdxml`
variants are out of scope. It shares `quick-xml` with the CML reader, so no new
dependency.
Note: **Odyssey** (Wavefunction Inc.'s teaching package, same vendor as
Spartan) writes **two unrelated layouts** and Megane reads both through one
parser that picks by **content, not extension** — either layout turns up under
either name. `.xodydata` is the modern XML default rooted at
`<odyssey_simulation>`: `<atom>` carries `element` and `xyz`, `<bond>` carries
`a`/`b`/`order`, and `<boundary box="x y z"/>` declares an orthorhombic
periodic cell. `.odydata` is the older text layout shared with Spartan's
archive input section (`ENDCART` / `ATOMLABELS` / `HESSIAN` … `ENDHESS`). Bond
orders are spelled `s`/`d`/`t`/`a` or as integers, and **aromatic collapses to
1** for display, matching the `.mol2` reader. Odyssey centres a periodic sample
on the box centre, so atoms are shifted by `+(x/2, y/2, z/2)` into a cell drawn
at the world origin. A file that declares no bonds falls back to distance
inference. Wavefunction publishes **no schema**, so the reader is written
against the element/attribute vocabulary its files use and fails loudly rather
than guessing; `<group charge>` / `<member entity>` formal charges are skipped
because there is no formal-charge channel to put them in, and
wavefunction-based surfaces (orbitals, densities, electrostatic potentials) are
not stored in these files at all. It reuses `quick-xml`, so no new dependency.
Note: **magres** files are read for their `[atoms]` block only — the lattice
and the labelled atoms become a normal periodic structure. Both block-delimiter
spellings found in the wild are accepted: the documented `[atoms]` … `[/atoms]`
and the XML-style `<atoms>` … `</atoms>` that CASTEP itself and CCP-NC's
`format.py` emit. Each block in a
magres file declares its **own** `units` line, and the parser honours them
independently (Angstrom or bohr for the lattice and the atoms separately)
rather than assuming Angstrom. The `ms` / `efg` / `isc` entries in `[magres]`
are 3×3 per-atom tensors with no home in the current renderer — showing them
wants a per-atom scalar channel (e.g. isotropic shielding = trace/3) that the
colour-by-property path could consume, plus optionally an ellipsoid
representation — so they are deliberately left for a follow-up. Only the
new-style `#$magres-abinitio-v1.0` variant is read; the **old-style**
(pre-2010) free-form grammar is a different language and is rejected with a
message that says so rather than misparsed.
Note: **GAMESS** support reads the program's printed **log output**, not a data
format. Every `COORDINATES OF ALL ATOMS ARE` banner block becomes a frame, so a
geometry optimisation scrubs on the timeline like a multi-frame XYZ and the
terminal `EQUILIBRIUM GEOMETRY LOCATED` block is simply the last one. The
banner's `(ANGS)` / `(BOHR)` argument is honoured, and the element comes from
the nuclear-charge column (rounded) for all-electron atoms. An ECP run prints
the *valence* charge instead (Pt with a 60-electron core shows `18.0`), so when
the atom label names an element heavier than the charge by exactly an ECP core
size, the label's element is used; the label is also the fallback when the
rounded charge is not an element. Bonds are inferred by distance because GAMESS
output carries no connectivity.

Note: **`.gamess` is the only extension registered for it.** GAMESS logs are
normally named `.log` or `.out`, and claiming those in the VS Code
`customEditors` selector or the JupyterLab filetypes would hijack every log file
in the user's workspace. Rename a log to `.gamess`, or load it through the Load
Structure node — that is the deliberate trade-off, not an oversight.
Note: **CASTEP `.phonon`** currently renders the **header only** — the unit
cell, fractional coordinates, and species become a normal periodic structure, so
the file opens and the cell draws. The frequencies and complex eigenvectors that
follow are parsed by the core (`phonon::parse_with_modes` returns a
`PhononModes` alongside the structure) but are not yet surfaced to the viewer:
displacing each atom along `Re(eigenvector)·cos(ωt)` over synthetic frames is a
**feature**, not a parser concern — it needs a pipeline node plus a q-point and
branch picker. That node should be **format-agnostic** so Molden's `[FREQ]` /
`[FR-NORM-COORD]` can share it rather than growing a second implementation, and
the issue asks for it to land separately.

Note: **`.jxyz`** is Jmol's second extension for plain XYZ, not a separate
format, so it is an **alias** to the XYZ reader rather than a second parser.
Megane's XYZ parser already covers everything Jmol's writes: multi-frame
blocks, `Lattice=` extended headers, and extra per-atom columns after x/y/z
(an atom name and a partial charge in Jmol's output), which are kept as the
per-atom label. It is registered on the same JupyterLab `IFileType` as `.xyz`
for the same reason.

Note: **`.extxyz`** is the extension ASE (and other ML-potential tooling) uses
for extended XYZ. It is the same grammar as `.xyz`, so it is also an **alias**
to the XYZ reader: `Lattice=` becomes the unit cell, `Properties=` columns
(`forces`, `velocities`, scalar per-atom properties) become channels, and
multi-frame files open as a trajectory — exactly as they do under `.xyz`,
including lazy streaming of large files in the web app, the JupyterLab
extension and the VS Code extension.

Note: **Heterogeneous frames** — trajectories whose frames differ in atom count (adsorption/GCMC/reactions), unit cell (variable-cell / NPT), or elements — are supported by every multi-frame structure format: **ASE `.traj`**, **multi-frame / extended XYZ** (per-frame atom count and per-frame `Lattice=`), and **multi-MODEL PDB** (per-model atom count). Frame 0 defines the base topology; per-frame differences are carried alongside and the viewer swaps atoms, bonds, and cell as you scrub. Uniform trajectories (constant atoms/topology/cell, the common case) use an unchanged fast path and are unaffected. Large heterogeneous XYZ/PDB files, and large `.traj` files and LAMMPS dumps whose atom count or elements change, that would otherwise stream lazily fall back to an eager parse so no frame is dropped; a large `.traj` or LAMMPS dump whose only change is its cell (NPT) still streams, each frame bringing its own cell.

### Volumetric formats

Scalar-field grids consumed by the **Load Volumetric** node and rendered by the
**Isosurface** node. A grid carries a field but **no atoms**, so it is always an
overlay on a separately-loaded structure — opening one standalone on JupyterLab
or VS Code surfaces an actionable error pointing at the Load Volumetric node,
the same guard the trajectory-only formats get.

| Format | Extensions | Standalone | Jupyter widget | JupyterLab | VS Code | React (npm) | Python |
|---|---|:---:|:---:|:---:|:---:|:---:|:---:|
| Gaussian CUBE | `.cube`, `.cub` | ✓ | — | ✓⁶ | ✓⁶ | ✓ | — |
| OpenDX | `.dx` | ✓ | — | ✓⁶ | ✓⁶ | ✓ | — |

⁶ Registered so the file opens Megane, which then explains that a grid needs a
structure to overlay. Load it through the **Load Volumetric** node in the
pipeline editor.

Both readers live in **TypeScript** (`src/pipeline/executors/parseCube.ts` and
`parseDx.ts`), not in `megane-core`, so there is no Python API for them. CUBE
coordinates are Bohr and converted to Ångström on read; OpenDX is already in
Ångström. Both use the same voxel ordering (ix outer, iz inner), so the
Isosurface node consumes them interchangeably.

**`.dx` is ambiguous.** OpenDX grids and JCAMP-DX spectra share the extension,
so dispatch sniffs the content: OpenDX opens with `object … class
gridpositions`, JCAMP-DX with `##TITLE=` / `##JCAMP-DX=`. A `.dx` given to the
Load Volumetric node that turns out to be a spectrum gets an explicit "not an
OpenDX grid, looks like a JCAMP-DX spectrum" error rather than a confusing parse
failure (and the Load Spectrum node does the mirror-image check).

### Trajectory formats

| Format | Extensions | Standalone | Jupyter widget | JupyterLab | VS Code | React (npm) | Python |
|---|---|:---:|:---:|:---:|:---:|:---:|:---:|
| XTC | `.xtc` | ✓ | API | ✓¹ | ✓¹ | ✓¹ | ✓ |
| DCD | `.dcd` | ✓ | API | ✓¹ | ✓¹ | ✓¹ | ✓ |
| LAMMPS dump | `.lammpstrj`, `.dump`, `.trj`, `dump.*` | ✓ | API | ✓ | ✓ | ✓ | ✓ |
| AMBER NetCDF | `.nc` | ✓ | API | ✓¹ | ✓¹ | ✓¹ | ✓ |

¹ Trajectory-only formats need a topology already loaded. Opening a `.xtc` /
`.dcd` / `.nc` directly surfaces an actionable error; recover by
opening a structure file (PDB, GRO, …) first or by wiring a Load Structure
node in the always-mounted pipeline editor. **LAMMPS dump is _not_
trajectory-only** — it opens standalone as a multi-frame structure (see the
Structure formats table); it is also listed here because it can additionally be
_attached_ onto a separately-loaded topology (which supplies true elements)
via the Load Trajectory node.

Note: **Heterogeneous frames** apply to the trajectory formats too. XTC, DCD, and
AMBER NetCDF carry a fixed atom count but a **per-frame unit cell** (variable-cell
/ NPT), now animated during playback instead of collapsed to one box. **LAMMPS
dump** additionally supports a **variable atom count** and per-frame atom type
(GCMC / deposition / evaporation): frame 0 defines the base topology (its type ids
are mapped to elements via the loaded structure) and the viewer adds/removes atoms
per frame. Constant-cell, constant-atom trajectories keep the fixed-stride fast
path. Large variable-atom LAMMPS dumps that would otherwise stream lazily fall
back to an eager parse so no frame is dropped. The Jupyter widget,
whose frames come from the Python kernel, receives the per-frame elements/cell
over its binary protocol as well.

Note: **Per-atom vectors** stored in a trajectory become vector channels for the
Vector Overlay node, as a LAMMPS dump's `vx vy vz` / `fx fy fz` columns do.
AMBER NetCDF `velocities` (multiplied by the variable's `scale_factor`
attribute, which AMBER sets to 20.455 so the values come out in Å/ps) and
`forces` become `velocity` and `force` channels, both from the eager parse and
when a large file streams lazily. ASE `.traj` `momenta` and the calculator's
`forces` become `momenta` and `force` channels. Momenta are kept as momenta,
because converting them to velocities needs masses that most files leave to
ASE's element table. A large (≥ 8 MB) `.traj` that streams lazily offers the
same channels: frame 0's come with the first paint and each later frame's as
the frame is read. A `.traj` that stores one of these arrays in only some frames
is parsed whole instead, since the eager parse keeps only frame 0's values of
it, with a warning. A streamed file offers every vector channel it carries, as
the eager parse does, whether it is a structure (`.traj`) or a trajectory
(LAMMPS dump, NetCDF). A multi-frame extXYZ whose later frames declare per-atom
`Properties=` columns is parsed whole rather than streamed, so it has the eager
parse's channels.

### Topology formats

Topology files carry bond information but no coordinates. They are used with
the **Add Bond** pipeline node to supply explicit connectivity when the
structure file does not encode it (e.g. pairing a PDB with a PSF, or a GRO
with a GROMACS `.top`).

| Format | Extensions | Standalone (Add Bond node) | React (npm) | Python |
|---|---|:---:|:---:|:---:|
| GROMACS topology | `.top` | ✓ | ✓ | ✓ |
| CHARMM/NAMD PSF | `.psf` | ✓ | ✓ | ✓ |

Python passes either file to the `AddBonds` node as `top=` (`AddBonds(top="topol.top")` / `AddBonds(top="system.psf")`, or `build_pipeline(..., top=...)`); the parsers are also callable directly as `megane.parsers.top.parse_top_bonds(path)` and `megane.parsers.psf.parse_psf_bonds(path)`. The JupyterLab and VS Code hosts mount the same Add Bond node in their pipeline editor, and both also pick up a GROMACS topology automatically when a `.gro` is opened next to a `.top` with the same stem (`conf.gro` → `conf.top`).

### Spectrum formats

Spectrum files carry a 2D (x, y) trace and **no atoms or coordinates at all**,
so they never reach the 3D renderer. They are opened with the **Load Spectrum**
pipeline node and drawn by the **Spectrum Plot** node, a terminal node that
produces no geometry.

| Format | Extensions | Standalone | Jupyter widget | JupyterLab | VS Code | React (npm) | Python |
|---|---|:---:|:---:|:---:|:---:|:---:|:---:|
| JCAMP-DX | `.jdx`, `.jcamp`, `.dx`³ | ✓ | API⁵ | ✓⁴ | ✓⁴ | ✓ | ✓ |

³ `.dx` is claimed by **both** JCAMP-DX and OpenDX volumetric grids, so it
cannot be dispatched by extension alone. The Load Spectrum node sniffs the file
head (`##TITLE=` / `##JCAMP-DX=` versus `object … class gridpositions`) and, when
a `.dx` turns out to be an OpenDX grid, reports that instead of failing
opaquely. Because the JupyterLab `IFileType` and VS Code `customEditors`
registries can only match on the name, both hosts register `.dx` as an OpenDX
**volumetric** grid, and opening a `.dx` directly always shows the
volumetric-grid message; only `.jdx` and `.jcamp` open as spectra. Load a
JCAMP-DX `.dx` through the Load Spectrum node instead.

⁴ A spectrum has no coordinates, so opening one from the JupyterLab file browser
or the VS Code editor surfaces an actionable message pointing at the Load
Spectrum → Spectrum Plot pair in the always-mounted pipeline editor, rather than
a blank viewport.

⁵ Jupyter widget: Python's `megane.load_jcampdx()` returns a `Spectrum`
(title / units / x / y), but the widget itself cannot plot one — the Spectrum
Plot node draws inside the pipeline editor, which the widget does not mount.

Note: **JCAMP-DX** decoding covers the plain **AFFN** form and all three
compressed **ASDF** forms — **SQZ** (sign-carrying digit), **DIF** (difference
from the previous ordinate, with its Y-value checkpoint at each line start), and
**DUP** (repeat the previous value _n_ times) — for both `##XYDATA=(X++(Y..Y))`
and `##XYPOINTS=(XY..XY)` tables. `##XFACTOR=` / `##YFACTOR=` are applied, and a
missing `##DELTAX=` is derived from `FIRSTX` / `LASTX` / `NPOINTS`.
**Compound (link) files** (`##BLOCKS=n` with embedded `##TITLE=` … `##END=`
blocks — multi-spectra collections, GC-MS runs, Bruker `*_assigned` exports)
are split and each block parsed with its own headers; the first full-spectrum
(`##XYDATA=`) block is shown, falling back to the first peak table, since the
plot surface renders one spectrum. **NTUPLES** exports (`##DATA CLASS=NTUPLES`,
Bruker XWIN-NMR/TopSpin) are read via their `##DATA TABLE= (X++(R..R)), XYDATA`
real page — the imaginary page is skipped and the abscissa is rebuilt from the
X variable's `##FIRST=` / `##LAST=` because Bruker writes the X column as a raw
point counter. True nD data (`##NUM DIM=` ≥ 2, e.g. HMBC) has no 1D rendering
and is rejected with a message that says so.

Sources of truth: `crates/megane-core/src/formats.rs` (the format registry the browser and Python `parse_*` bindings are both generated from), `python/megane/parsers/dispatch.py` (Python extension → parser dispatch used by `LoadStructure`), `src/parsers/fileNames.ts` (`STRUCTURE_EXTS` / `TRAJECTORY_EXTS`, the standalone accept lists that `src/components/nodes/LoadStructureNode.tsx` and `LoadTrajectoryNode.tsx` use, plus filename-based dispatch for extensionless VASP files), `src/components/nodes/AddBondNode.tsx` (topology accept list), `src/pipeline/executors/parseVolumetric.ts` (volumetric accept list + `.dx` content sniffing), `src/parsers/spectrum.ts` (spectrum accept list and JCAMP-DX/OpenDX sniffing), `jupyterlab-megane/src/filetypes.ts` (JupyterLab `IFileType` registrations), `src/hosts/classifyStandaloneFile.ts` (the trajectory-, volumetric- and spectrum-only guards plus the `.gro` → sibling `.top` lookup used by the JupyterLab DocWidget, derived from the lists above; the VS Code extension host, compiled apart from `src/`, keeps a test-pinned copy of the lookup in `vscode-megane/src/extension.ts`), `vscode-megane/package.json` (VS Code `customEditors`).

## UI features

| Feature | Standalone | Jupyter widget | JupyterLab | VS Code | React (npm) | Python |
|---|:---:|:---:|:---:|:---:|:---:|:---:|
| Drag-and-drop (a `.megane.json` with its files onto the viewer; structure / trajectory files onto the Load Structure / Load Trajectory nodes) | ✓ | — | — | — | ✓ (onto the Load nodes) | n/a |
| Built-in file picker | ✓ | — | host | host | ✓ | n/a |
| Load Structure / Load Trajectory: open a file on the machine Megane runs on, not the browser's (*Open from server…* / *Open from remote…*)¹¹ | ✓ (`megane serve`) | — | ✓ (Jupyter server's files) | ✓ (VS Code Remote, code-server) | — | n/a |
| Visual pipeline editor | ✓ | — | ✓ | ✓ | ✓ | n/a |
| Pipeline *Templates* menu: applying one loads the template's own demo files (structure, trajectory, volumetric grids) in place of whatever was open | ✓ | — | ✓ | ✓ | graph only (the host supplies the files) | n/a |
| Open a `.megane.json` together with the files its nodes name (Load Structure / Trajectory / Vector / Volumetric / Spectrum, Add Bond topology), sent as raw bytes so binary formats such as ASE `.traj` survive¹³ | ✓ (drop the files together) | — | ✓ (read beside the pipeline file) | ✓ (read beside the pipeline file) | ✓ (`openFile(file, { companions })`) | n/a |
| Quick Style panel (style, color, atom size / opacity, bond width / opacity, polyhedra, labels, perspective, cell axes) | ✓ (Inspector tab) | ✓¹² (`quick_style=True`) | ✓ (Inspector tab) | ✓ (Inspector tab) | ✓ (Inspector tab) | n/a |
| Trajectory timeline / scrubbing | ✓ | ✓ | ✓ | ✓ | ✓ | n/a |
| Trajectory playback without a running backend (shared / reopened document) | ✓ | ✓⁷ | ✓ | ✓ | ✓ | n/a |
| WebSocket trajectory streaming | backend only¹⁰ | — | — | — | — | n/a |
| Parsing in a Web Worker; trajectories, multi-frame XYZ / multi-MODEL PDB, LAMMPS dumps and ASE `.traj` of 8 MB or more stream frames on demand¹⁴ | ✓ | — | ✓ | ✓ | — | n/a |
| Multi-layer rendering | ✓ | ✓ (via pipeline) | ✓ | ✓ | ✓ | n/a |
| Solvent-accessible surface (SAS) | ✓ | ✓ (via pipeline) | ✓ | ✓ | ✓ | n/a |
| Surface mesh (alpha-shape envelope) | ✓ | ✓ (via pipeline) | ✓ | ✓ | ✓ | n/a |
| Crystallographic symmetry expansion for CIF (asymmetric unit → full cell) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (`Symmetry`) |
| Wrap / unwrap periodic coordinates (pipeline node) | ✓ | ✓ (via pipeline) | ✓ | ✓ | ✓ | ✓ (`Wrap`) |
| Replicate supercell (pipeline node) | ✓ | ✓ (via pipeline) | ✓ | ✓ | ✓ | ✓ (`Replicate`) |
| Structure editing — Megane Builder (open a file by dialog or drop, or start a new document — empty cell or bulk crystal — from the File menu on the operations rail; add / delete / move atoms, bonds, elements with the tool's own settings and keyboard shortcuts; molecule library with presets, sketches, file imports and saved selections, placed with *Add* / the *Place* tool; Clean up with RDKit; save XYZ / PDB / MOL, and CIF / POSCAR when there is a cell)⁸ | ✓ (`/builder.html`) | ✓ (`megane.Builder(path)`) | ✓ (Megane sidebar panel) | ✓ (Megane activity-bar view) | — | ✓ (`megane.Builder`: `load`, `text`, `save`, `to_ase`) |
| Builder: where *Save* writes | download | kernel working directory (`save_dir`), never overwriting | server contents, asks before replacing | save dialog | — | n/a |
| Builder: Ketcher sketcher (the library's *Sketch…*) | ✓ | — (*Paste MOL* / SMILES instead) | ✓ | ✓ | — | n/a |
| Builder *Python tools*: *Tools*-menu entries backed by an MCP tool server (liquid box, polymer chain, solvate, … — see [Builder Tool Contract](dev/builder-tools.md)) | ✓ (Streamable HTTP servers the page reaches itself) | — | ✓ (stdio and Streamable HTTP servers from `MeganeBuilderTools.mcp_servers` in the Jupyter server's configuration, through Megane's server extension; needs `megane[tools]`; the reference server needs no entry with uv) | ✓ (stdio and Streamable HTTP servers from the `megane.builder.mcpServers` setting, through the extension host; the reference server needs no setting with uv) | — | — |
| Builder *Flow* mode: blocks (molecule from SMILES or the library, the Manual structure, the built-in bulk crystal / supercell / slab / polymer chain / place-on-surface blocks, tool-server tools) wired and run; *Templates* (liquid mixture, molecules on a slab, polymer melt, water on a slab, crystal supercell); a result opened in Manual mode; flows saved / opened as `.megane-flow.json` | ✓ | ✓ (no tool blocks: the widget has no tool servers, so the templates that pack a box or solvate stop at that block) | ✓ | ✓ | — | — |
| Edit-history replay on `load_structure.edits` (the Builder's history format, applied to the file as loaded) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (`LoadStructure(edits=…)`) |
| Structure export (XYZ / PDB / MOL / CIF / POSCAR writer; CIF and POSCAR need a cell) | ✓ | — | ✓ | ✓ (save dialog) | ✓ | ✓ (`write_structure` / `save_structure`) |
| `frame_change` callback | ✓ (React prop) | ✓ (Python event) | ✓ (status bar) | ✓ (status bar) | ✓ (React prop) | n/a |
| `selection_change` / `measurement` events | ✓ (React props) | ✓⁹ | ✓² | ✓² | ✓ (React props) | n/a |
| Programmatic frame seek (`frame_index = N`) | ✓ | ✓ | ✓³ | ✓⁴ | ✓ | n/a |
| Export downloads (render output, pipeline JSON, measurement CSV/JSON) | ✓ | ✓⁵ | ✓ | ✓ (save dialog) | ✓ | n/a |
| Animation export (GIF)⁶ | ✓ | ✓⁵ | ✓ | ✓ (save dialog) | ✓ | n/a |
| Publication-quality snapshot (Render → *Quality: Publication*: soft shadows, ambient occlusion, ground shadow, anti-aliasing) | ✓ | —¹⁶ | ✓ | ✓ (save dialog) | ✓ (`MoleculeRenderer.renderStudio`) | n/a |
| Immersive view in a VR / passthrough-AR headset (WebXR; *VR* / *AR* buttons, viewer and Builder)¹⁵ | ✓ | ✓¹⁵ | ✓¹⁵ | — | ✓ (`MoleculeRenderer.enterXR`) | n/a |

³ JupyterLab: call `meganeReactView.seekFrame(N)` on a `MeganeReactView` (structure viewer) or `MeganePipelineReactView` (`.megane.json` Pipeline Viewer) instance obtained from its widget tracker. This delegates to `seekFrame(N)` of the tab's own playback store (each document tab has its own set of viewer stores, `jupyterlab-megane/src/tabStores.ts`).

⁴ VS Code: call `vscode.commands.executeCommand('megane.seekFrame', N)` from another extension, or call `meganeEditorProvider.seekFrame(N)` on an `MeganeEditorProvider` reference. The command posts a `seekFrame` message to the most recently active Megane tab (Molecular Viewer or `.megane.json` Pipeline Viewer).

⁵ Jupyter widget: export downloads work when the notebook runs in a browser (JupyterLab, Jupyter Notebook). Inside a VS Code notebook the widget renders in a sandboxed webview with no path to the extension host, so downloads are unavailable — see Known gaps.

⁶ GIF is the only export that runs in a Web Worker (gif.js encodes there; MP4 uses MediaRecorder on the main thread). The encoder source is inlined into each host bundle and loaded from a `blob:` URL, so it does not depend on the host's asset base path — resolving it as a URL broke JupyterLab (#497) and VS Code (#599), in both cases hanging the encode instead of erroring. Keep it worker-source-inlined when touching `resolveGifWorkerScript`.

⁷ Jupyter widget: opt-in with `set_pipeline(pipe, embed_trajectory=True | "auto")` or `view_traj(..., embed_trajectory=...)`, which embeds every frame in the widget state. By default frames stay in the kernel and are sent as playback comes to them, so playback needs a running kernel. The other hosts parse the file in the browser and never depend on a backend for frames.

⁸ Megane Builder outside the web app: the **VS Code** extension adds a *Megane* container to the activity bar whose *Builder* view has *New Structure* and *Open File in Builder…*, plus *Open in Megane Builder* on structure files in the Explorer's context menu and in a Megane viewer tab's title bar; each opens a Builder editor tab. The **JupyterLab** extension adds a *Megane* panel to the left sidebar (*Open Builder* and the structure files of the file browser's folder), *Open in Megane Builder* in the file browser's context menu, and a *Megane Builder* launcher item; each opens a main-area Builder tab with a document of its own (*Open Builder* a new one every time, a file one tab, which asking again reveals), as VS Code's editor tabs do. The **Jupyter widget** is `megane.Builder("file.sdf")` in a cell: Python opens files in it (`load`, `load_text`) and reads the edited structure back (`n_atoms`, `text("pdb")`, `save(path)`, `to_ase()`); RDKit's module is sent by the kernel on first use rather than shipped in every notebook. In the VS Code Builder, RDKit's and Ketcher's workers are built into the bundle and get their `.wasm` from the page, for the same reason as the viewer's parse worker (footnote ¹⁴). Each separate `Builder` edits its own document; showing the same one in two outputs moves it to the newer output. Keyboard shortcuts act only while the focus is in the Builder on the embedded hosts.

⁹ Jupyter widget: `measurement` fires for every measurement the viewer computes, whether the atoms were picked by right-clicking in the viewer or set from Python. `selection_change` fires only when Python assigns `selected_atoms` — the front end never writes a click selection back to that traitlet, so right-clicking atoms updates `measurement` but not `selected_atoms`.

¹⁰ The `megane serve` backend exposes the `/ws` WebSocket endpoint and its binary protocol (and the **Streaming** pipeline node consumes that data), but the bundled viewer page currently starts in its in-browser data mode and does not connect to `/ws`: files are opened and parsed in the browser. See [Standalone web app](guide/cli.md).

¹¹ Each Load node's own button opens the browser's file dialog, which only sees the user's computer. When Megane runs elsewhere, a second button opens a file on that machine instead: under **`megane serve`** it is *Open from server…*, Megane's own dialog over the server's `/api/files` endpoints, rooted at the folder the server was started in (`--files-root` to change it, `--no-files` to turn it off) and served only to clients on the server's own machine — which includes an SSH tunnel — unless `--files-any-host` is given; on **JupyterLab** it is *Open from server…*, the same dialog over the Jupyter server's contents, starting in the file browser's folder; on **VS Code** it is *Open from remote…*, VS Code's own open dialog, shown when the window is remote (SSH, WSL, containers, Codespaces) or runs in a browser (code-server). The host's source is registered with `setRemoteFileSource` (`src/remote/fileSource.ts`). The node stores the file's name, as for an uploaded file. `megane serve` marks the page it serves (`<meta name="megane-server-files">`) when it serves the file API to that browser, and the web app asks for `/api/files` only on a marked page (or under the Vite dev server, which proxies `/api` to `megane serve`), so static hosting, `--no-files` and refused clients neither show the button nor send the request.

¹² Jupyter widget: off by default; `MolecularViewer(quick_style=True)` (or `viewer.quick_style = True`) shows the panel in the viewer's top-right corner. It needs data loaded with `set_pipeline()` — on the deprecated `load()` path it is shown disabled. Its edits are written back to the widget's pipeline JSON, so they survive re-displaying the widget and are kept in the notebook's saved widget state; calling `set_pipeline()` again replaces them. Selection layers (the lower half of the Inspector) are not available in the widget.

¹³ The node types that carry a file, and the param naming it, are listed once in `src/pipeline/companionFiles.ts` (`COMPANION_FILE_PARAMS`); the JupyterLab pipeline document reads it directly, and the VS Code extension host, compiled apart from `src/`, keeps a copy pinned to it by a unit test. Files are matched back to their nodes by basename in `openPipeline` (`src/pipeline/openFile.ts`), and only paths inside the pipeline file's folder are read. The structures are drawn as soon as they are parsed, and each of the other files is attached when it is there: a companion can also be `{ name, file }` with a promise of the file, for a host that is still fetching it. The JupyterLab pipeline document passes such promises, fetches the structures before the rest, and shows the viewer once they are drawn (`onStructuresShown`). A large trajectory or multi-frame structure among them streams its frames as one opened on its own does (¹⁴). The Jupyter widget has no file side to read from: `set_pipeline()` sends the parsed data itself.

¹⁴ The JupyterLab labextension builds the parse worker with webpack (`src/parsers/parseWorker.webpack.ts`); the VS Code webview inlines it into `webview.js` (with the WASM glue folded in) and hands it a `WebAssembly.Module` compiled on the page, since a worker's requests to the extension's resource origin stop getting an answer once the webview's service worker has been stopped for being idle (`src/utils/workerAssets.ts`). Both hosts start the worker and compile its WASM while the document's bytes are still on their way (`prewarmParseWorker`), and hand the parsers the bytes they already hold (`fileFromBytes`) rather than reading them back through the Blob API. The JupyterLab structure viewer opens its document with a content-less, read-only model (`jupyterlab-megane/src/rawModel.ts`) and downloads the raw bytes from the server's `/files/` endpoint instead of loading them into JupyterLab's document model; a Save on the viewer tab fails rather than writing an empty file. It downloads them in pieces with HTTP range requests (`jupyterlab-megane/src/serverFileBytes.ts`): an ASE `.traj` larger than 2 MB + 64 kB, or any other file larger than 8 MB + 4 MB, comes head and tail first and its middle after, so frame 0 is drawn when a few megabytes have arrived rather than the whole file — what matters on a remote Jupyter server; a server that ignores ranges sends the file whole as before. That middle, and every file the pipeline document fetches, stays in the browser's blob storage, where the worker reads what it needs, instead of in the page's memory. The VS Code extension host sends only structure files below 8 MB (and files of a virtual workspace) with their bytes. Any other file it announces by name and size and keeps open (`vscode-megane/src/hostFiles.ts`): the webview's parsers read it by range (`src/hosts/hostFiles.ts`, `rangedFile` in `src/parsers/fileBytes.ts`), the worker reads 4 MB ahead of a trajectory that plays and keeps up to 128 MB of what it read, and the extension host builds the frame index of an XTC, a LAMMPS dump or a multi-frame XYZ / PDB next to the file, with the scan the worker runs on the other hosts (`src/parsers/frameIndex.ts`), so a file is streamed without crossing into the webview whole. Frame 0 of a `.traj` is found from the head alone even when ASE has moved the file's offset table out of both pieces (it does once a trajectory passes 42 frames, writing the larger table after frame 42). While the rest of a file loads behind its first frame, the viewer redraws only when the camera moves or every 250 ms (`src/renderer/backgroundLoad.ts`). A streamed file stays in its `File` on every host: the worker indexes it from windows of the file — XTC frame headers (`indexXtcFileCore`), the lines of a multi-frame XYZ / PDB or LAMMPS dump (`indexStructureFileCore`, `indexDumpFileCore`, `indexDumpStructureCore`), a DCD / NetCDF header (`indexBinaryTrajectoryFileCore`), a `.traj`'s offset table and frame records (`indexTrajFileCore`) — and reads each frame's bytes when the frame is shown, and the decoded-frame caches stop at 32 MiB (`src/stream/frameCacheCapacity.ts`), so memory does not grow with the trajectory. Structure files are handed to the worker as a `File` too and decoded there, rather than as a JavaScript string.

¹⁵ WebXR needs a secure page (HTTPS or `localhost`) in a browser that can start an immersive session — Meta Quest Browser, or Chrome / Edge on a PC with a VR runtime — and an iframe host must grant `xr-spatial-tracking`. The buttons (`src/components/XRControls.tsx`) render only for the modes `navigator.xr.isSessionSupported` accepts, so they are absent everywhere else. JupyterLab and the Jupyter widget show them when JupyterLab itself is opened in such a browser; the VS Code webview (custom editor and notebook) has no WebXR, so VS Code never does. In the headset a panel plays the trajectory and measures (with hands or controllers) and atom labels show; in Megane Builder's Manual mode the panel carries its tools, their settings and Undo / Redo / Save instead, and the hands edit atoms and bonds as the mouse does — see Known gaps for what stays on the page. Usage: [VR and AR headsets](guide/vr.md).

¹⁶ The Render dialog lives in the pipeline editor, which the Jupyter widget does not mount (see CRITICAL RULE #7 in `AGENTS.md`), so the widget has no way to start a publication render. The renderer itself is shared, so a widget-side API could expose it later.

Notes:

- **host** means the parent app provides the file picker (the JupyterLab file browser, the VS Code explorer); Megane itself does not render one.
- The Jupyter widget intentionally does not mount the visual pipeline editor — pipelines are built in Python (`megane.Pipeline`) and pushed via `MolecularViewer.set_pipeline()`. Use the standalone app, JupyterLab extension, VS Code extension, or the npm `MeganeViewer` to edit pipelines visually. The opt-in Quick Style panel (¹²) is the only in-widget control that edits the pipeline, and only the parameters listed above.
- The standalone app, the JupyterLab extension and the VS Code extension parse in a Web Worker and stream the frames of large (≥ 8 MB) trajectories, multi-frame XYZ / PDB files, LAMMPS dumps and ASE `.traj` files on demand (¹⁴); the Jupyter widget and the npm component decode full trajectories into memory (the widget's kernel reads XTC / DCD / NetCDF frames from the file one at a time).
- The standalone React `MeganeViewer` exposes an `onFrameChange?: (frame: number) => void` prop that fires on every trajectory frame transition — useful for keeping a host Plotly figure in sync.
- The standalone React `MeganeViewer` also exposes `onSelectionChange?: (selection: SelectionState) => void` (fires on every atom selection change; data: `{ atoms: number[] }`) and `onMeasurementChange?: (measurement: Measurement | null) => void` (fires when a distance/angle/dihedral measurement is computed or cleared). `onMeasurementChange` matches the Jupyter widget's `measurement` event; the widget's `selection_change` only reports selections set from Python (see ⁹).
- ² On **JupyterLab**, `selection_change` / `measurement` events are surfaced via `subscribeSelectionChange` and `subscribeMeasurementChange` on `MeganeReactView` and `MeganePipelineReactView` — consumable by other JupyterLab extensions. On **VS Code**, they are forwarded to the extension host as `selectionChange` / `measurementChange` webview messages and reflected in the status bar (atom count or measurement label).

## Load methods / APIs

How data gets into the viewer on each platform:

| Platform | Primary load path | API surface |
|---|---|---|
| **Standalone** | Drag-and-drop, file dialog (the page does not yet load the file passed to `megane serve <file>`, see ¹⁰) | `parseStructureFile(file)` (TypeScript), pipeline node `LoadStructure` / `LoadTrajectory` |
| **Jupyter widget** | Python only — no in-cell file picker | `MolecularViewer.load(pdb_path, xtc=, traj=)` (deprecated) or `MolecularViewer.set_pipeline(Pipeline)` (recommended) |
| **JupyterLab** | Click a registered file type in the file browser | Downloads the file's raw bytes from the Jupyter server's `/files/` endpoint (`jupyterlab-megane/src/serverFileBytes.ts`, used by `MeganeDocWidget.tsx`); the document model is content-less (`rawModel.ts`). `.megane.json` pipelines are read from `context.model` (`MeganePipelineDocWidget.tsx`) |
| **VS Code** | Open a registered file from the explorer; extension host posts `loadFile` / `loadPipeline` to the webview, which then reads large files by range (¹⁴) | `postMessage({ type: "loadFile", … })` (`vscode-megane/webview/main.tsx`, `src/hosts/hostFiles.ts`) |
| **React (npm)** | Host-wired upload/drag-drop into `MeganeViewer`, or a `pipeline` prop on `PipelineViewer` (`fileUrl` fetched at mount) | `parseStructureFile(file)` / `parseStructureText(text)`, `MoleculeRenderer.loadSnapshot(snapshot)` |
| **Python** | `from megane import …` or `from megane.parsers import …` | Top-level `megane`: `load_pdb`, `load_cif`, `load_jcampdx` (JCAMP-DX spectra), `load_lammps_data`, `load_lammpstrj_structure`, `load_traj`, `load_trajectory` (XTC), `load_xyz_trajectory`, `load_vasp`, `load_molden`, `load_xsf`, `load_cml`, `load_c3xml`, `load_odydata`, `load_magres`, `load_gamess`, `load_phonon`. Full set via `megane.parsers`: additionally `load_gro`, `load_mol`, `load_sdf`, `load_mol2`, `load_dcd`, `load_netcdf`, `load_lammpstrj`. The `LoadStructure(path)` pipeline node reads every structure format by extension (`megane.parsers.dispatch`), mmCIF and AMBER prmtop included. `load_jcampdx` returns a `Spectrum` (title/units/x/y) rather than a structure, since a spectrum has no atoms. Raw PyO3 functions (all formats including mmCIF and AMBER prmtop) are in the native extension `megane_parser`: `from megane import megane_parser; megane_parser.parse_mmcif(text)`, `megane_parser.parse_prmtop(text)`, etc. |

## Known gaps

These are formats or features that the parser layer supports but a given platform does not yet wire into its UI. They are documented here so users do not file bugs against expected-but-absent behaviour.

- **Trajectory-only opens require a topology first.** On VS Code and JupyterLab, opening a `.xtc` / `.dcd` / `.nc` file before any structure is loaded surfaces a friendly error. The recommended flow is to open the structure first, or to use the pipeline editor (always mounted on these hosts) to wire a Load Structure node. (LAMMPS dump `.lammpstrj` / `.dump` / `.trj` is exempt — it opens standalone as a multi-frame structure.)
- **Export downloads do not work for the Jupyter widget inside a VS Code notebook.** Browsers download exports via a synthetic `<a download>` click, and the VS Code custom editor relays them to the extension host (`saveFile` webview message → native save dialog). The anywidget running inside VS Code's notebook renderer webview can do neither — the sandbox ignores anchor downloads and provides no bridge to the extension host. Use JupyterLab (or the VS Code custom editor on a structure file) to export.
- **Jupyter widget has no in-cell file picker or drag-and-drop.** This is intentional — the widget is Python-driven. Use `set_pipeline()` with a `Pipeline` to load any supported format. (The `megane.Builder` widget is the exception: it keeps the Builder's own *Open…* and drop.)
- **Megane Builder's Python tools (MCP) and Ketcher are not everywhere.** The *Tools* menu needs a tool server the Builder can reach. The web app connects to a Streamable HTTP server itself; VS Code's extension host starts or reaches the servers of the `megane.builder.mcpServers` setting for it (a webview can do neither), and in JupyterLab Megane's Jupyter server extension does the same for `MeganeBuilderTools.mcp_servers`. The Jupyter-widget Builder leaves the menu out. The Jupyter widget also leaves out Ketcher (~20 MB per notebook); its sketch dialog takes a pasted MOL block or SMILES, which RDKit embeds in 3D as usual.
- **The Builder's edit history does not survive a reload.** On every host the document is the structure plus its edit list in the page; reloading the page (or, for the Jupyter widget, re-opening the notebook) brings back the last structure the widget wrote to Python, not its Undo history.
- **Wrap and Replicate map a trajectory only when it is routed through them.** Both nodes take the trajectory on their `trajectory` input and hand the mapped one on; frames wired from `LoadTrajectory` straight to the viewport are drawn as the file has them, over a structure the node did change. The default pipelines route the trajectory through both. A frame is mapped in the cell the renderer draws for it: its own when the trajectory's cell varies, the structure file's otherwise. Wrap therefore also works on a topology without a cell (PSF, prmtop) when the frames bring one; Replicate needs the cell on the structure — without one it passes everything through unchanged. The Jupyter widget follows the same rules: Python delivers the frames, and the widget passes each one through the pipeline before drawing it.
- **Jupyter widget has no visual pipeline editor.** The editor's React surface relies on host chrome (drag handles, side panel layout) that the anywidget cell cannot reliably render, so it is only shipped on the standalone app, JupyterLab extension, and VS Code extension. Build pipelines in Python with `megane.Pipeline` and push them via `MolecularViewer.set_pipeline()`.
- **`selection_change` / `measurement` events on JupyterLab use a subscription API, not a Python callback.** The JupyterLab DocWidget has no Python kernel connection, so there is no Python callback surface. Use `subscribeSelectionChange` and `subscribeMeasurementChange` on `MeganeReactView` / `MeganePipelineReactView` from another JupyterLab extension.
- **`frame_change` callback for JupyterLab is surfaced as a status-bar frame counter.** The JupyterLab DocWidget has no Python kernel connection, so there is no Python callback surface. Instead, when `IStatusBar` is available, the current frame index is shown in the JupyterLab status bar (right side). It follows whichever structure-viewer or Pipeline Viewer tab has focus. The `subscribeFrameChange` method on `MeganeReactView` and `MeganePipelineReactView` can also be used by other JupyterLab extensions to react to frame changes.
- **The immersive (VR / AR) view edits atoms and bonds in the Builder, nothing else.** In a headset you can grab, turn and scale the structure, play its trajectory and measure from the headset panel, and read atom labels; in Megane Builder's Manual mode the panel also carries the tools (Select, Move, Add atom, Bond, Element, Delete, Place), their settings and Undo / Redo / Clean up / Save, and the hands edit as the mouse does. The pipeline editor, Inspector and the other panels, the cell-axes inset, and the Builder's File / Structure / Tools menus, Inspector fields, History list and Flow mode stay on the page. VS Code has no WebXR at all (¹⁵).
- **CIF symmetry expansion is a pipeline node, on by default; mmCIF is not expanded.** Since 0.14.0 the `.cif` parser returns the asymmetric unit as the file declares it, plus the raw `_symmetry_equiv_pos_as_xyz` operations (parser-purity rule #11) — expansion happens in the `symmetry` node, which the default pipelines and the crystal templates carry in `expand` mode on every host, so a CIF still renders the packed unit cell (VESTA-style) by default. Set the node's `mode` to `"none"` to see the raw asymmetric unit. Two consequences: a pipeline saved before 0.14.0 has no `symmetry` node, so a CIF loaded through it shows the asymmetric unit until you add one; and `megane.load_cif(...)`, which is the parser rather than the pipeline, now reports the asymmetric-unit atom count with the operations exposed as `symmetry_ops`. CIFs without symmetry operations (or with only the identity) are unchanged either way. The mmCIF/PDBx parser deliberately does **not** auto-expand — macromolecular depositions are shown as the deposited model. To then tile multiple cells, add a `Replicate` node (`megane.Replicate(nx, ny, nz)`), which is pure translational replication of the already-expanded cell.
