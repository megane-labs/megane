# JupyterLab extension

The Megane JupyterLab extension adds a document-style molecular viewer to JupyterLab. Open a supported file from the JupyterLab file browser and it renders in its own tab with the full pipeline editor — no notebook cell required.

## Installation

The labextension ships inside the `megane` wheel, so a single install covers it:

```bash
pip install megane
```

Restart JupyterLab after installing. The extension registers automatically — no `jupyter labextension install` step is needed.

New to the viewer? [First steps in JupyterLab](./jupyterlab-walkthrough.md) walks through opening a structure, turning and restyling it, measuring a distance and playing a trajectory, with sample files to follow along.

## Opening files

Double-click any supported file in the JupyterLab file browser and Megane opens it in a document tab:

| File type | Extensions |
|-----------|-----------|
| Structures | `.pdb`, `.gro`, `.xyz`, `.jxyz`, `.extxyz`, `.mol`, `.sdf`, `.mol2`, `.cif`, `.mmcif`, `.data`, `.lammps`, `data.*`, `*.data.<n>`, `.prmtop`, `.traj`, `.lammpstrj`, `.dump`, `.trj`, `dump.*`, `POSCAR`, `CONTCAR`, `XDATCAR`, `.vasp`, `.molden`, `.xsf`, `.axsf`, `.cml`, `.c3xml`, `.xodydata`, `.odydata`, `.magres`, `.gamess`, `.phonon` |
| Trajectories | `.xtc`, `.dcd`, `.nc` |
| Volumetric grids | `.cube`, `.cub`, `.dx` |
| Spectra | `.jdx`, `.jcamp` |
| Pipelines | `.megane.json` |

The VASP names are matched as filenames rather than extensions, so `POSCAR`, `POSCAR.orig` and friends all open.

LAMMPS names files by a leading keyword as well as by extension, so `data.*` (a LAMMPS data file, e.g. `data.peptide`) and `dump.*` (a dump, e.g. `dump.melt`) open too, as do numbered data files with `.data.` in the middle followed by a digit (`sample.data.001`). A name that ends in an extension another file type claims keeps opening the way it did — `dump.xyz` and `sample.data.1.xyz` as XYZ, `data.json`, `data.csv` and `sample.data.json` in JupyterLab's own viewers — and a file claimed by such a name whose contents turn out not to be LAMMPS is reopened in the editor JupyterLab would otherwise use. A `.lammps` file gets the same check, so LAMMPS's log (`log.lammps`) and input scripts such as `in.lammps` open in the text editor.

`.dx` is shared by OpenDX grids and JCAMP-DX spectra, and a JupyterLab file type can only match on the name, so `.dx` is registered as an OpenDX grid. Load a JCAMP-DX `.dx` spectrum through the **Load Spectrum** node instead, which tells the two apart by content.

When you open a `.gro` file, Megane also looks for a GROMACS topology with the same stem in the same folder (`conf.gro` → `conf.top`) and, if one exists, uses its bonds.

Trajectory-only formats (`.xtc`, `.dcd`, `.nc`) and volumetric grids (`.cube`, `.cub`, `.dx`) need a structure loaded first — open the structure file, then wire the trajectory or grid in through the pipeline editor. Opening one directly surfaces an actionable error. Spectra (`.jdx`, `.jcamp`) have no atoms at all; opening one points you at the **Load Spectrum** → **Spectrum Plot** nodes. LAMMPS dumps are *not* in that group: they carry their own topology in frame 0, so `.lammpstrj` / `.dump` / `.trj` open standalone as multi-frame structures (and can still be attached to a separate topology through the Load Trajectory node).

## Visual pipeline editor

The JupyterLab DocWidget mounts the full visual pipeline editor, so you can build and edit visualization workflows by wiring nodes, just as in the standalone web app. Pipelines saved as `.megane.json` reopen in the same editor (the **Megane Pipeline Viewer**); the files their loader nodes name (Load Structure, Load Trajectory, Load Vector, Load Volumetric, Load Spectrum, and an Add Bond topology file) are fetched relative to the `.megane.json` file's folder, and absolute paths or paths that leave that folder are ignored. The structure is shown as soon as it has loaded; a trajectory and the other files follow as they arrive. The viewer tabs are read-only: editing the pipeline does not rewrite the opened file, and exports download through the browser. Each tab keeps its own pipeline, measurements and frame until it is closed; playback rests while another tab is in front.

The **Load Structure** and **Load Trajectory** nodes have two buttons: *Load structure…* (or *Load trajectory…*) opens the browser's file dialog (files on your computer), and **Open from server…** browses the Jupyter server's files — what the file browser shows — starting in the file browser's current folder. Use the second one when JupyterLab runs on a remote machine.

## Megane Builder (structure editor)

Click the *Megane* panel (the Megane logo) in the left sidebar: **Open
Builder**, or click one of the structure files it lists from the file
browser's folder. Structure files also have **Open in Megane Builder** in the
file browser's context menu, and the launcher has a **Megane Builder** card (both
commands are also in the command palette under *Megane*).
*Save* writes into the server's file tree. See
[Megane Builder](builder.md#in-vs-code-jupyterlab-and-notebooks).

The Builder's **Tools** menu connects to MCP tool servers listed under
`MeganeBuilderTools.mcp_servers` in the Jupyter server's configuration; it
needs the optional MCP client, `pip install "megane[tools]"`. With
[uv](https://docs.astral.sh/uv/) installed, **Connect to
megane-builder-tools** needs no configuration (see
[Python tools](builder.md#python-tools)). The Builder's *Flow* mode builds a
model by connecting blocks, and saves flows as `.megane-flow.json` (see
[Flow mode](builder.md#flow-mode)).

## Events for other extensions

The JupyterLab DocWidget has no Python kernel connection, so events are surfaced as a subscription API rather than a Python callback. Other JupyterLab extensions can react to viewer state via `subscribeFrameChange`, `subscribeSelectionChange`, and `subscribeMeasurementChange`, and seek with `seekFrame(index)`, on both the structure viewer (`MeganeReactView`) and the Megane Pipeline Viewer (`MeganePipelineReactView`). When `IStatusBar` is available, the frame index of the current Megane tab, of either kind, is also shown in the JupyterLab status bar.

For a per-platform breakdown of supported formats and UI features (including known gaps), see [Platform Support](/platform-support).
