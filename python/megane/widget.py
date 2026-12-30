"""anywidget-based Jupyter widget for megane molecular viewer."""

from __future__ import annotations

import json
import pathlib
import warnings
from collections import defaultdict
from typing import TYPE_CHECKING, Callable, Literal

import anywidget
import traitlets

from megane.parsers.common import encode_trajectory_frame
from megane.parsers.pdb import load_pdb
from megane.protocol import encode_snapshot, encode_trajectory

if TYPE_CHECKING:
    from megane.parsers.common import Trajectory
    from megane.pipeline import Pipeline

_STATIC_DIR = pathlib.Path(__file__).parent / "static"

#: anywidget front-end versions a MolecularViewer (live or saved) renders with.
ANYWIDGET_FRONTEND_RANGE = ">=0.9.0"

#: Largest encoded trajectory ``set_pipeline(..., embed_trajectory="auto")``
#: embeds in the widget state (and so in a saved notebook), in bytes.
EMBED_TRAJECTORY_AUTO_LIMIT = 20 * 1024 * 1024

#: ``type`` of the custom messages that carry trajectory frames. The front end
#: asks with ``{type, epoch, indices}``. Python answers with ``{type, epoch,
#: failed}``: one MSG_FRAME message per buffer, and the indices it cannot read.
FRAMES_MESSAGE = "megane:frames"

#: Most frames the front end may ask for in one message.
FRAMES_REQUEST_LIMIT = 64

#: An answer holds one frame, and more of them only up to this many bytes, so
#: that the front end keeps hearing from the kernel over a slow connection.
FRAMES_ANSWER_BYTES = 1024 * 1024


def _encode_embedded_trajectory(traj: Trajectory, limit: int | None) -> bytes | None:
    """Encode every frame of *traj* as one MSG_TRAJECTORY message.

    Returns None as soon as the frames exceed *limit* bytes, so an oversized
    trajectory is never encoded in full.
    """
    frames: list[bytes] = []
    total = 0
    for idx in range(traj.n_frames):
        frame = encode_trajectory_frame(traj, idx)
        total += len(frame)
        if limit is not None and total > limit:
            return None
        frames.append(frame)
    return encode_trajectory(frames)


def _encode_frame(trajectories: list[Trajectory], idx: int) -> bytes | None:
    """Encode frame *idx* of the first trajectory that has it, if any does."""
    for traj in trajectories:
        if 0 <= idx < traj.n_frames:
            return encode_trajectory_frame(traj, idx)
    return None


class MolecularViewer(anywidget.AnyWidget):
    """Interactive molecular viewer widget for Jupyter notebooks.

    Usage:
        >>> import megane
        >>> viewer = megane.MolecularViewer()
        >>> viewer.load("protein.pdb")
        >>> viewer  # displays in notebook cell

    With trajectory:
        >>> viewer.load("protein.pdb", xtc="trajectory.xtc")
        >>> viewer.frame_index = 50  # jump to frame 50

    External event triggers:
        >>> # Set atom selection programmatically
        >>> viewer.selected_atoms = [10, 20, 30, 40]
        >>> print(viewer.measurement)  # dihedral angle result

        >>> # React to events
        >>> @viewer.on_event("measurement")
        ... def on_measurement(data):
        ...     print(f"Measured: {data}")

        >>> # Plotly integration example
        >>> fig = go.FigureWidget(data=[go.Scatter(x=times, y=energies)])
        >>> def on_click(trace, points, state):
        ...     viewer.frame_index = points.point_inds[0]
        >>> fig.data[0].on_click(on_click)
    """

    _esm = _STATIC_DIR / "widget.js"
    _css = ""

    # anywidget pins the front end to the minor version installed next to the
    # kernel ("~0.9.*" for 0.9.x), and a notebook saves that range with its
    # widget state. Opened in a Jupyter whose anywidget front end is another
    # minor version, the viewer then fails with "Module anywidget, version
    # ~0.9.* is not registered". megane's state reads the same in every
    # anywidget front end since 0.9, so accept any of them.
    _model_module_version = traitlets.Unicode(ANYWIDGET_FRONTEND_RANGE).tag(sync=True)
    _view_module_version = traitlets.Unicode(ANYWIDGET_FRONTEND_RANGE).tag(sync=True)

    # Binary data synced to JS (as DataView)
    _snapshot_data = traitlets.Bytes(b"").tag(sync=True)
    _frame_data = traitlets.Bytes(b"").tag(sync=True)
    # Every trajectory frame at once (MSG_TRAJECTORY), set by
    # set_pipeline(..., embed_trajectory=...). When present the front end plays
    # back from it without the kernel, and _frame_data is not sent.
    _trajectory_data = traitlets.Bytes(b"").tag(sync=True)

    # Trajectory state
    frame_index = traitlets.Int(0).tag(sync=True)
    total_frames = traitlets.Int(0).tag(sync=True)

    # Counts the trajectories this viewer has been given. Requests for frames
    # and their answers name it, so that no frame of a previous trajectory is
    # ever shown.
    _trajectory_epoch = traitlets.Int(0).tag(sync=True)
    # Set by the front end, together with frame_index, to the frame it moves to
    # and draws from the frames it has asked for (FRAMES_MESSAGE). While both
    # are equal, _frame_data is not sent; -1 asks for it again.
    _front_end_frame = traitlets.Int(-1).tag(sync=True)

    # External event triggers (Python → JS)
    selected_atoms = traitlets.List(traitlets.Int(), []).tag(sync=True)

    # Measurement result (JS → Python)
    _measurement_json = traitlets.Unicode("").tag(sync=True)

    # Camera state (JS ↔ Python). Persisted by anywidget kernel-side storage.
    # Schema: {"mode": "orthographic"|"perspective", "position": [x,y,z],
    #           "target": [x,y,z], "zoom": float, "up": [x,y,z]}
    # `up` was added with the free-rotation trackball; states saved before it
    # (no `up`) still restore with the camera's current up vector.
    camera_state = traitlets.Dict({}).tag(sync=True)

    # Pipeline data delivery (the visual pipeline editor is intentionally
    # not surfaced in the widget — it lives in the standalone webapp,
    # JupyterLab labextension and VSCode extension only). The Quick Style
    # panel writes its edits back here (JS → Python).
    _pipeline_json = traitlets.Unicode("").tag(sync=True)
    _node_snapshots_data = traitlets.Dict(
        value_trait=traitlets.Bytes(),
    ).tag(sync=True)

    #: Show the Quick Style panel (style, color, atom size / opacity, bond
    #: width / opacity, polyhedra, labels, perspective) in the top-right
    #: corner. Its edits change the viewer's pipeline and are kept in the
    #: notebook's widget state; calling :meth:`set_pipeline` again replaces
    #: them.
    quick_style = traitlets.Bool(False).tag(sync=True)

    # Internal (not synced)
    _structure = None
    _trajectory = None

    def __init__(self, *args, **kwargs):
        """Create a molecular viewer widget.

        Data is supplied via :meth:`load` (deprecated) or :meth:`set_pipeline`.
        The visual pipeline editor is not available in the widget; use the
        standalone web app, JupyterLab extension, or VSCode extension to
        edit pipelines visually.

        Pass ``quick_style=True`` (or set :attr:`quick_style` later) to show
        the Quick Style panel for simple appearance changes. It needs data
        loaded with :meth:`set_pipeline`.
        """
        super().__init__(*args, **kwargs)
        self._event_handlers: dict[str, list[Callable]] = defaultdict(list)
        self._pipeline_ref: Pipeline | None = None
        self.on_msg(self._on_frames_request)

    def load(
        self,
        pdb_path: str,
        xtc: str | None = None,
        traj: str | None = None,
    ) -> None:
        """Load a molecular structure, optionally with a trajectory.

        The structure path is dispatched by extension to the appropriate
        Rust-backed parser (any structure format megane reads; see
        :mod:`megane.parsers.dispatch`).
        For multi-frame XYZ files the trajectory is inferred automatically.

        .. deprecated::
            Use :meth:`set_pipeline` with a :class:`~megane.pipeline.Pipeline`
            instead. The legacy single-snapshot path remains for backward
            compatibility but does not expose the full pipeline graph API.

        Args:
            pdb_path: Path to a structure file. The argument retains its
                historic name but accepts any format supported by
                :func:`megane.pipeline._load_structure_file`.
            xtc: Optional path to an XTC trajectory file. Only valid when
                ``pdb_path`` is a PDB file (XTC requires PDB topology).
            traj: Optional path to an ASE .traj file. When provided,
                *pdb_path* is ignored and both structure and trajectory
                are read from the .traj file.
        """
        warnings.warn(
            "MolecularViewer.load() is deprecated and will be removed in a future major release. "
            "Use set_pipeline() with a Pipeline instead. "
            "See the Megane documentation for migration examples.",
            DeprecationWarning,
            stacklevel=2,
        )
        # One state update, so the front end never pairs the new structure with
        # the previous one's frame.
        with self.hold_sync():
            trajectory = self._load_files(pdb_path, xtc, traj)
            self._trajectory_epoch += 1
            self._trajectory = trajectory
            self._trajectory_data = b""
            self._start_over()

    def _load_files(self, pdb_path: str, xtc: str | None, traj: str | None) -> Trajectory | None:
        """Read the files given to :meth:`load`: take the structure over, return the trajectory."""
        if traj is not None:
            from megane.parsers.traj import load_traj

            structure, trajectory = load_traj(traj)
            self._structure = structure
            self._snapshot_data = encode_snapshot(structure)
            return trajectory

        ext = pathlib.Path(pdb_path).suffix.lower()

        # Multi-frame XYZ: structure + trajectory come from the same file.
        if ext in (".xyz", ".extxyz"):
            from megane.parsers.xyz import load_xyz_trajectory

            structure, trajectory = load_xyz_trajectory(pdb_path)
            self._structure = structure
            self._snapshot_data = encode_snapshot(structure)
            if xtc is not None:
                raise ValueError(
                    "xtc= cannot be combined with an .xyz structure path; "
                    "use set_pipeline() with LoadTrajectory(xyz=...) instead."
                )
            return trajectory if trajectory.n_frames > 1 else None

        # Generic structure dispatch — covers PDB, GRO, MOL, SDF, CIF,
        # LAMMPS .data / .lammps. Falls back to the historic load_pdb
        # path so any caller that supplies extension-less PDB text still
        # works.
        if ext == ".pdb" or ext == "":
            structure = load_pdb(pdb_path)
        else:
            from megane.pipeline import _load_structure_file

            structure = _load_structure_file(pdb_path)

        self._structure = structure
        self._snapshot_data = encode_snapshot(structure)

        if xtc is None:
            return None
        if ext not in (".pdb", ""):
            raise ValueError(
                f"xtc= requires a PDB topology file; got {ext!r}. "
                "Use set_pipeline() with LoadTrajectory(xtc=...) for non-PDB topologies."
            )
        from megane.parsers.xtc import load_trajectory

        return load_trajectory(pdb_path, xtc, n_atoms=structure.n_atoms)

    @traitlets.observe("frame_index")
    def _on_frame_change(self, change: dict) -> None:
        """Send the new frame, unless the front end draws it by itself."""
        idx = change["new"]
        if idx != self._front_end_frame:
            self._send_frame(idx)
        self._fire_event("frame_change", {"frame_index": idx})

    @traitlets.observe("_front_end_frame")
    def _on_front_end_frame_change(self, change: dict) -> None:
        """Send the current frame once the front end asks for ``_frame_data`` again.

        It does so when the playhead has come to rest, so that a notebook saved
        then holds the frame on screen.
        """
        if change["new"] < 0:
            self._send_frame(self.frame_index)

    def _trajectories(self) -> list[Trajectory]:
        """Where frames come from: the pipeline's trajectories, then :meth:`load`'s."""
        trajectories = list(self._pipeline_ref._trajectories.values()) if self._pipeline_ref is not None else []
        if self._trajectory is not None:
            trajectories.append(self._trajectory)
        return trajectories

    def _send_frame(self, idx: int) -> None:
        """Put frame *idx* into ``_frame_data``, if there is such a frame."""
        # An embedded trajectory is played back by the front end itself.
        if self._trajectory_data:
            return
        frame = _encode_frame(self._trajectories(), idx)
        if frame is not None:
            self._frame_data = frame

    def _start_over(self) -> None:
        """Go to frame 0 of the trajectory there is now, drawn from the structure itself."""
        trajectories = self._trajectories()
        self.total_frames = trajectories[0].n_frames if trajectories else 0
        self.frame_index = 0
        self._front_end_frame = -1
        # Cleared last: going to frame 0 may have filled it.
        self._frame_data = b""

    def _on_frames_request(self, _widget: object, content: object, _buffers: object) -> None:
        """Answer the front end's request for frames (see :data:`FRAMES_MESSAGE`)."""
        if not isinstance(content, dict) or content.get("type") != FRAMES_MESSAGE:
            return
        # Listed before the epoch is compared: a cell may be replacing them in
        # another thread, and it counts the epoch up first.
        trajectories = self._trajectories()
        epoch, indices = content.get("epoch"), content.get("indices")
        if (
            epoch != self._trajectory_epoch
            or not isinstance(indices, list)
            or len(indices) > FRAMES_REQUEST_LIMIT
            or any(type(idx) is not int for idx in indices)
        ):
            return
        frames: list[bytes] = []
        failed: list[int] = []
        size = 0
        for idx in indices:
            try:
                frame = _encode_frame(trajectories, idx)
            except (OSError, ValueError):
                # Reported when the playhead gets there: the front end leaves
                # a frame it could not have to _frame_data.
                frame = None
            if frame is None:
                failed.append(idx)
                continue
            if frames and size + len(frame) > FRAMES_ANSWER_BYTES:
                self.send({"type": FRAMES_MESSAGE, "epoch": epoch, "failed": []}, frames)
                frames, size = [], 0
            frames.append(frame)
            size += len(frame)
        self.send({"type": FRAMES_MESSAGE, "epoch": epoch, "failed": failed}, frames)

    @traitlets.observe("_measurement_json")
    def _on_measurement_change(self, change: dict) -> None:
        """Fire measurement event when JS sends measurement data."""
        raw = change["new"]
        if not raw:
            self._fire_event("measurement", None)
            return
        data = json.loads(raw)
        self._fire_event("measurement", data)

    @traitlets.observe("selected_atoms")
    def _on_selected_atoms_change(self, change: dict) -> None:
        """Fire selection_change event."""
        self._fire_event(
            "selection_change",
            {
                "atoms": list(change["new"]),
            },
        )

    @property
    def measurement(self) -> dict | None:
        """Current measurement result, or None if fewer than 2 atoms selected.

        Returns a dict with keys: type, value, label, atoms.
        Example: {'type': 'dihedral', 'value': 120.5, 'label': '120.5°',
                  'atoms': [10, 20, 30, 40]}
        """
        if not self._measurement_json:
            return None
        return json.loads(self._measurement_json)

    def on_event(self, event_name: str, callback: Callable | None = None):
        """Register a callback for an event.

        Can be used as a decorator or a method call:

            @viewer.on_event("measurement")
            def on_measurement(data):
                print(data)

            # or equivalently:
            viewer.on_event("measurement", on_measurement)

        Supported events:
            - "frame_change": fired when frame_index changes.
              Data: {"frame_index": int}
            - "selection_change": fired when selected_atoms changes.
              Data: {"atoms": list[int]}
            - "measurement": fired when a measurement is computed.
              Data: {"type": str, "value": float, "label": str,
                     "atoms": list[int]} or None

        Args:
            event_name: Name of the event.
            callback: Callable to invoke. If None, returns a decorator.

        Returns:
            The callback (for decorator usage).
        """
        if callback is not None:
            self._event_handlers[event_name].append(callback)
            return callback

        # Decorator usage
        def decorator(fn: Callable) -> Callable:
            self._event_handlers[event_name].append(fn)
            return fn

        return decorator

    def off_event(self, event_name: str, callback: Callable | None = None):
        """Remove event callback(s).

        Args:
            event_name: Name of the event.
            callback: Specific callback to remove. If None, removes all
                callbacks for the event.
        """
        if callback is None:
            self._event_handlers.pop(event_name, None)
        else:
            handlers = self._event_handlers.get(event_name, [])
            self._event_handlers[event_name] = [h for h in handlers if h is not callback]

    def set_pipeline(
        self,
        pipeline: Pipeline | None,
        embed_trajectory: bool | Literal["auto"] = False,
    ) -> None:
        """Apply a pipeline to this viewer.

        By default the trajectory stays in the kernel, which sends frames as
        playback comes to them, so playback needs a running kernel. Embedding
        sends every frame to the front end up front instead: playback then works
        without a kernel, including in a notebook reopened from its saved
        widget state, at the cost of storing the frames in that state.

        Changes made in the Quick Style panel (:attr:`quick_style`) are part
        of the viewer's pipeline, so applying a pipeline here replaces them.

        The viewer starts over at frame 0: :attr:`frame_index` is reset and
        :attr:`total_frames` becomes the new pipeline's frame count (0 without
        a trajectory), so no frame of the previous trajectory is shown.

        Args:
            pipeline: A :class:`~megane.pipeline.Pipeline` instance,
                or ``None`` to clear the pipeline.
            embed_trajectory: ``True`` embeds the trajectory whatever its
                size. ``"auto"`` embeds it when the encoded frames fit in
                :data:`EMBED_TRAJECTORY_AUTO_LIMIT` bytes and otherwise warns
                and keeps it in the kernel. ``False`` (the default) never
                embeds.

        Raises:
            ValueError: if *embed_trajectory* is not ``True``, ``False`` or
                ``"auto"``.
        """
        if embed_trajectory not in (True, False, "auto"):
            raise ValueError(f"embed_trajectory must be True, False or 'auto'; got {embed_trajectory!r}.")

        first_traj = next(iter(pipeline._trajectories.values()), None) if pipeline is not None else None
        trajectory_data = b""
        if first_traj is not None and embed_trajectory:
            limit = EMBED_TRAJECTORY_AUTO_LIMIT if embed_trajectory == "auto" else None
            data = _encode_embedded_trajectory(first_traj, limit)
            if data is None:
                warnings.warn(
                    f"Trajectory exceeds the {EMBED_TRAJECTORY_AUTO_LIMIT // (1024 * 1024)} MB "
                    "auto-embed limit, so it stays in the kernel and playback needs a running "
                    "kernel. Pass embed_trajectory=True to embed it anyway.",
                    UserWarning,
                    stacklevel=2,
                )
            else:
                trajectory_data = data

        # One state update, so the front end never pairs the new pipeline with
        # the previous one's frame: a stale _frame_data (or frame_index) would
        # be drawn onto a structure with the same atom count, and a stale
        # total_frames would show a timeline for a static structure.
        with self.hold_sync():
            self._trajectory_epoch += 1
            # Store trajectory refs for lazy loading (_trajectories reads it)
            self._pipeline_ref = pipeline
            self._trajectory_data = trajectory_data
            if pipeline is None:
                self._pipeline_json = ""
                self._node_snapshots_data = {}
            else:
                # Send per-node binary snapshot data
                self._node_snapshots_data = dict(pipeline._node_data)
                # Send pipeline config JSON
                self._pipeline_json = json.dumps(pipeline.to_dict())
            # Back to the state of a viewer given this pipeline first.
            self._start_over()

    def _fire_event(self, event_name: str, data) -> None:
        """Invoke all registered callbacks for an event."""
        for handler in self._event_handlers.get(event_name, []):
            handler(data)
