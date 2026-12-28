/**
 * Selection Inspector — a lightweight third editing surface (alongside the
 * visual pipeline Editor and the AI Chat) for "change how it looks". The Quick
 * Style section on top restyles the whole structure (`QuickStylePanel`); the
 * Selections below restyle a subset, inspired by OVITO's Expression Select.
 *
 * The user builds selections from structure-aware chips (the actual elements /
 * residues / chains present) or a raw expression, tunes appearance (color,
 * representation, size, opacity, visibility), and the panel compiles each
 * "layer" straight into ordinary pipeline nodes via `setInspectorLayers`. Those
 * nodes appear verbatim in the Editor tab — editing here *is* editing the
 * pipeline (see `pipeline/inspectorSync.ts`).
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  useScopedPipelineStore,
  useScopedPipelineUIStore,
  useScopedInspectorStore,
  usePipelineStoreApi,
} from "../stores/MeganeProvider";
import { QuickStylePanel, COLOR_MODE_LABELS, REP_LABELS } from "./QuickStylePanel";
import { getStructureFacts, type StructureFacts } from "../ai/structureSummary";
import { evaluateSelection, validateQuery } from "../pipeline/selection";
import {
  buildQueryFromChips,
  quickSelectExpression,
  indicesToExpression,
  type QuickSelectKind,
} from "../pipeline/inspectorQuery";
import {
  defaultInspectorAppearance,
  layersFromGraph,
  type InspectorLayer,
  type InspectorAppearance,
} from "../pipeline/inspectorSync";
import type { ColorMode, RepresentationMode } from "../pipeline/types";

const panelStyle: React.CSSProperties = {
  flex: 1,
  overflowY: "auto",
  padding: 12,
  display: "flex",
  flexDirection: "column",
  gap: 12,
  fontSize: 13,
  color: "var(--megane-text)",
};

const sectionStyle: React.CSSProperties = {
  border: "1px solid var(--megane-border-solid)",
  borderRadius: 8,
  padding: 10,
  display: "flex",
  flexDirection: "column",
  gap: 8,
  background: "var(--megane-surface-solid)",
};

const sectionTitleStyle: React.CSSProperties = {
  fontSize: 11,
  fontWeight: 700,
  letterSpacing: 0.4,
  textTransform: "uppercase",
  color: "var(--megane-text-secondary)",
};

const chipRowStyle: React.CSSProperties = { display: "flex", flexWrap: "wrap", gap: 6 };

const selectStyle: React.CSSProperties = {
  fontSize: 13,
  color: "var(--megane-text-body)",
  background: "var(--megane-surface-muted)",
  border: "1px solid var(--megane-border-strong)",
  borderRadius: 4,
  padding: "3px 6px",
};

function chipStyle(active: boolean): React.CSSProperties {
  return {
    fontSize: 12,
    padding: "3px 9px",
    borderRadius: 999,
    cursor: "pointer",
    border: active ? "1px solid #2563eb" : "1px solid var(--megane-border-strong)",
    background: active ? "#2563eb" : "var(--megane-surface-muted)",
    color: active ? "#fff" : "var(--megane-text-body)",
    userSelect: "none",
  };
}

function toggle<T>(set: Set<T>, value: T): Set<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

function newLayer(existing: InspectorLayer[]): InspectorLayer {
  let max = 0;
  for (const l of existing) {
    const m = l.id.match(/(\d+)$/);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  const n = max + 1;
  return {
    id: `layer-${n}`,
    name: `Layer ${n}`,
    query: "",
    appearance: defaultInspectorAppearance(),
  };
}

export function PipelineInspector() {
  // The rendered snapshot lives on the primary particle stream (as in
  // MeganeViewer); fall back to the legacy top-level `snapshot` for hosts that
  // set it directly (Jupyter widget / tests).
  const pipelineApi = usePipelineStoreApi();
  const snapshot = useScopedPipelineStore(
    (s) => s.viewportState.particles[0]?.source ?? s.snapshot,
  );
  // Residue labels ride on the snapshot (see `resolveEffectiveLabels`), so
  // the live count and chips match what the Filter node selects.
  const atomLabels = snapshot?.atomLabels ?? null;
  const setInspectorLayers = useScopedPipelineStore((s) => s.setInspectorLayers);
  const setMode = useScopedPipelineUIStore((s) => s.setMode);
  const isActiveMode = useScopedPipelineUIStore((s) => s.mode === "inspector");

  const setPreviewIndices = useScopedInspectorStore((s) => s.setPreviewIndices);
  const boxSelectActive = useScopedInspectorStore((s) => s.boxSelectActive);
  const setBoxSelectActive = useScopedInspectorStore((s) => s.setBoxSelectActive);
  const boxResult = useScopedInspectorStore((s) => s.boxResult);
  const pickedAtom = useScopedInspectorStore((s) => s.pickedAtom);

  // The panel stays mounted behind the Editor tab. Reading the structure takes a
  // pass over every atom and label, so it is done once the panel shows; behind
  // the tab it keeps what it showed last.
  const lastFacts = useRef<StructureFacts | null>(null);
  const facts = useMemo(() => {
    if (isActiveMode) lastFacts.current = getStructureFacts(snapshot, atomLabels);
    return lastFacts.current;
  }, [isActiveMode, snapshot, atomLabels]);

  // The graph is the only source of truth: layers are re-read from it on every
  // change, so a re-opened .megane.json, an applied template or chat pipeline,
  // and edits made in the Editor tab all show up here.
  const graphNodes = useScopedPipelineStore((s) => s.nodes);
  const layers = useMemo(() => layersFromGraph(graphNodes), [graphNodes]);
  const [selectedId, setActiveId] = useState<string | null>(null);
  const activeId = layers.some((l) => l.id === selectedId) ? selectedId : (layers[0]?.id ?? null);

  // Per-active-layer chip composer state. Reset whenever the active layer
  // changes (we don't parse arbitrary raw expressions back into chips).
  const [chipEls, setChipEls] = useState<Set<string>>(new Set());
  const [chipRes, setChipRes] = useState<Set<string>>(new Set());
  const [chipChains, setChipChains] = useState<Set<string>>(new Set());
  const [withinR, setWithinR] = useState<string>("");
  const [customQuery, setCustomQuery] = useState(false);

  useEffect(() => {
    // Reset the chip composer when switching layers.
    setChipEls(new Set());
    setChipRes(new Set());
    setChipChains(new Set());
    setWithinR("");
    setCustomQuery(false);
  }, [activeId]);

  const active = layers.find((l) => l.id === activeId) ?? null;

  function commit(next: InspectorLayer[]) {
    setInspectorLayers(next);
  }

  function updateActive(mutate: (l: InspectorLayer) => InspectorLayer) {
    if (!active) return;
    commit(layers.map((l) => (l.id === active.id ? mutate(l) : l)));
  }

  function updateAppearance(patch: Partial<InspectorAppearance>) {
    updateActive((l) => ({ ...l, appearance: { ...l.appearance, ...patch } }));
  }

  function regenerateFromChips(
    els: Set<string>,
    res: Set<string>,
    chains: Set<string>,
    radius: string,
  ) {
    const r = radius.trim() === "" ? null : Number(radius);
    const query = buildQueryFromChips({
      elements: [...els],
      resnames: [...res],
      chains: [...chains],
      withinRadius: r,
    });
    updateActive((l) => ({ ...l, query }));
  }

  function handleAddLayer() {
    const layer = newLayer(layers);
    const next = [...layers, layer];
    commit(next);
    setActiveId(layer.id);
  }

  function handleDeleteLayer(id: string) {
    const next = layers.filter((l) => l.id !== id);
    commit(next);
    if (activeId === id) setActiveId(next.length > 0 ? next[next.length - 1].id : null);
  }

  const queryValidation = active ? validateQuery(active.query) : { valid: true };
  const activeQuery = active?.query ?? "";
  const selectedCount = useMemo(() => {
    if (!isActiveMode || !snapshot || !active || !queryValidation.valid) return null;
    try {
      const sel = evaluateSelection(active.query, snapshot, atomLabels);
      return sel === null ? snapshot.nAtoms : sel.size;
    } catch {
      return null;
    }
  }, [isActiveMode, snapshot, atomLabels, active, queryValidation.valid]);

  function setActiveQuery(query: string) {
    setCustomQuery(true);
    updateActive((l) => ({ ...l, query }));
  }

  // Publish the active selection to the 3D view as a live green highlight —
  // only while the Inspector tab is showing.
  useEffect(() => {
    if (!isActiveMode || !snapshot || !active || !queryValidation.valid) {
      setPreviewIndices(null);
      return;
    }
    try {
      const sel = evaluateSelection(activeQuery, snapshot, atomLabels);
      // A null selection means "all atoms" — don't flood the view with green.
      setPreviewIndices(sel === null ? null : [...sel]);
    } catch {
      setPreviewIndices(null);
    }
    return () => setPreviewIndices(null);
  }, [isActiveMode, snapshot, atomLabels, activeQuery, active?.id, queryValidation.valid]);

  // Consume a completed 3D box selection into the active layer's expression.
  const lastBoxToken = useRef(0);
  useEffect(() => {
    if (!boxResult || boxResult.token === lastBoxToken.current) return;
    lastBoxToken.current = boxResult.token;
    if (!isActiveMode || !active) return;
    setActiveQuery(indicesToExpression(boxResult.indices));
    setBoxSelectActive(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boxResult]);

  function applyQuickSelect(kind: QuickSelectKind) {
    if (!pickedAtom) return;
    const expr = quickSelectExpression(kind, pickedAtom);
    if (expr) setActiveQuery(expr);
  }

  if (!facts) {
    return (
      <div style={panelStyle} data-testid="pipeline-inspector">
        <QuickStylePanel store={pipelineApi} />
        <div style={{ color: "var(--megane-text-secondary)", fontSize: 13 }}>
          Load a structure to start selecting atoms.
        </div>
      </div>
    );
  }

  return (
    <div style={panelStyle} data-testid="pipeline-inspector">
      <QuickStylePanel store={pipelineApi} />

      {/* Selection layers: restyle a subset on top of the Quick Style */}
      <div style={sectionStyle}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={sectionTitleStyle}>Selections</span>
          <button
            data-testid="inspector-add-layer"
            onClick={handleAddLayer}
            style={{ ...selectStyle, cursor: "pointer" }}
          >
            + Add selection
          </button>
        </div>
        {layers.length === 0 ? (
          <div style={{ color: "var(--megane-text-muted)", fontSize: 12 }}>
            No selections yet — add one to color or restyle a subset of atoms.
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {layers.map((l) => (
              <div
                key={l.id}
                data-testid={`inspector-layer-${l.id}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "4px 6px",
                  borderRadius: 6,
                  cursor: "pointer",
                  background: l.id === activeId ? "rgba(99, 102, 241, 0.15)" : "transparent",
                }}
                onClick={() => setActiveId(l.id)}
              >
                <span
                  style={{
                    width: 12,
                    height: 12,
                    borderRadius: 3,
                    background: l.appearance.colorEnabled
                      ? l.appearance.uniformColor
                      : "var(--megane-border-strong)",
                    flexShrink: 0,
                  }}
                />
                <span style={{ flex: 1, fontSize: 12 }}>{l.name}</span>
                <code
                  style={{
                    fontSize: 10,
                    color: "var(--megane-text-secondary)",
                    maxWidth: 120,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {l.query || "all"}
                </code>
                <button
                  data-testid={`inspector-delete-${l.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDeleteLayer(l.id);
                  }}
                  style={{
                    border: "none",
                    background: "none",
                    cursor: "pointer",
                    color: "var(--megane-text-muted)",
                  }}
                  aria-label={`Delete ${l.name}`}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {active && (
        <>
          {/* Selection builder */}
          <div style={sectionStyle} data-testid="inspector-selection">
            <span style={sectionTitleStyle}>Selection</span>

            {/* Pick from the 3D view */}
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
              <span
                data-testid="inspector-box-toggle"
                style={chipStyle(!!boxSelectActive)}
                onClick={() => setBoxSelectActive(!boxSelectActive)}
              >
                {boxSelectActive ? "Box select: ON — drag in 3D" : "▣ Box select in 3D"}
              </span>
              {pickedAtom && (
                <>
                  <span style={{ fontSize: 11, color: "var(--megane-text-secondary)" }}>
                    Atom #{pickedAtom.index}:
                  </span>
                  <span
                    data-testid="inspector-quick-element"
                    style={chipStyle(false)}
                    onClick={() => applyQuickSelect("element")}
                  >
                    same element
                  </span>
                  {pickedAtom.resname && (
                    <span style={chipStyle(false)} onClick={() => applyQuickSelect("resname")}>
                      same residue
                    </span>
                  )}
                  {pickedAtom.chain && (
                    <span style={chipStyle(false)} onClick={() => applyQuickSelect("chain")}>
                      same chain
                    </span>
                  )}
                  {pickedAtom.moleculeId != null && (
                    <span style={chipStyle(false)} onClick={() => applyQuickSelect("molecule")}>
                      same molecule
                    </span>
                  )}
                  <span style={chipStyle(false)} onClick={() => applyQuickSelect("index")}>
                    just this
                  </span>
                </>
              )}
            </div>

            <div style={{ fontSize: 11, color: "var(--megane-text-secondary)" }}>Elements</div>
            <div style={chipRowStyle}>
              {facts.elements.map((e) => (
                <span
                  key={e.symbol}
                  data-testid={`inspector-chip-element-${e.symbol}`}
                  style={chipStyle(chipEls.has(e.symbol))}
                  onClick={() => {
                    const next = toggle(chipEls, e.symbol);
                    setChipEls(next);
                    setCustomQuery(false);
                    regenerateFromChips(next, chipRes, chipChains, withinR);
                  }}
                >
                  {e.symbol} ({e.count})
                </span>
              ))}
            </div>

            {facts.resnames.length > 0 && (
              <>
                <div style={{ fontSize: 11, color: "var(--megane-text-secondary)" }}>Residues</div>
                <div style={chipRowStyle}>
                  {facts.resnames.map((r) => (
                    <span
                      key={r}
                      data-testid={`inspector-chip-resname-${r}`}
                      style={chipStyle(chipRes.has(r))}
                      onClick={() => {
                        const next = toggle(chipRes, r);
                        setChipRes(next);
                        setCustomQuery(false);
                        regenerateFromChips(chipEls, next, chipChains, withinR);
                      }}
                    >
                      {r}
                    </span>
                  ))}
                </div>
              </>
            )}

            {facts.chains.length > 0 && (
              <>
                <div style={{ fontSize: 11, color: "var(--megane-text-secondary)" }}>Chains</div>
                <div style={chipRowStyle}>
                  {facts.chains.map((c) => (
                    <span
                      key={c}
                      data-testid={`inspector-chip-chain-${c}`}
                      style={chipStyle(chipChains.has(c))}
                      onClick={() => {
                        const next = toggle(chipChains, c);
                        setChipChains(next);
                        setCustomQuery(false);
                        regenerateFromChips(chipEls, chipRes, next, withinR);
                      }}
                    >
                      {c}
                    </span>
                  ))}
                </div>
              </>
            )}

            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <label style={{ fontSize: 11, color: "var(--megane-text-secondary)" }}>
                Within (Å)
              </label>
              <input
                data-testid="inspector-within"
                type="number"
                min={0}
                step={0.5}
                value={withinR}
                placeholder="—"
                style={{ ...selectStyle, width: 70 }}
                onChange={(e) => {
                  setWithinR(e.target.value);
                  if (!customQuery)
                    regenerateFromChips(chipEls, chipRes, chipChains, e.target.value);
                }}
              />
              <span style={{ fontSize: 11, color: "var(--megane-text-muted)" }}>of the above</span>
            </div>

            {/* Raw expression (source of truth) */}
            <div style={{ fontSize: 11, color: "var(--megane-text-secondary)" }}>Expression</div>
            <textarea
              data-testid="inspector-query"
              className="nodrag"
              value={active.query}
              placeholder='e.g. element == "C" and within 5 of (resname == "HEM")'
              rows={2}
              spellCheck={false}
              style={{
                ...selectStyle,
                fontFamily: "monospace",
                fontSize: 12,
                resize: "vertical",
                borderColor: queryValidation.valid
                  ? "var(--megane-border-strong)"
                  : "var(--megane-danger)",
              }}
              onChange={(e) => {
                setCustomQuery(true);
                updateActive((l) => ({ ...l, query: e.target.value }));
              }}
            />
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}>
              <span
                data-testid="inspector-selected-count"
                style={{
                  color: queryValidation.valid
                    ? "var(--megane-success-text)"
                    : "var(--megane-danger)",
                }}
              >
                {queryValidation.valid
                  ? selectedCount != null
                    ? `${selectedCount} atom${selectedCount === 1 ? "" : "s"} selected`
                    : ""
                  : queryValidation.error}
              </span>
            </div>
          </div>

          {/* Appearance */}
          <div style={sectionStyle} data-testid="inspector-appearance">
            <span style={sectionTitleStyle}>Appearance</span>

            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                data-testid="inspector-color-enabled"
                type="checkbox"
                checked={active.appearance.colorEnabled}
                onChange={(e) => updateAppearance({ colorEnabled: e.target.checked })}
              />
              <span style={{ fontSize: 12, width: 70 }}>Color</span>
              <select
                data-testid="inspector-color-mode"
                value={active.appearance.colorMode}
                disabled={!active.appearance.colorEnabled}
                style={{ ...selectStyle, flex: 1 }}
                onChange={(e) => updateAppearance({ colorMode: e.target.value as ColorMode })}
              >
                {(Object.entries(COLOR_MODE_LABELS) as [ColorMode, string][]).map(([v, label]) => (
                  <option key={v} value={v}>
                    {label}
                  </option>
                ))}
              </select>
              {active.appearance.colorMode === "uniform" && (
                <input
                  data-testid="inspector-color-value"
                  type="color"
                  disabled={!active.appearance.colorEnabled}
                  value={active.appearance.uniformColor}
                  onChange={(e) => updateAppearance({ uniformColor: e.target.value })}
                  style={{
                    width: 36,
                    height: 24,
                    border: "1px solid var(--megane-border-strong)",
                    borderRadius: 4,
                    padding: 0,
                  }}
                />
              )}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                data-testid="inspector-rep-enabled"
                type="checkbox"
                checked={active.appearance.representationEnabled}
                onChange={(e) => updateAppearance({ representationEnabled: e.target.checked })}
              />
              <span style={{ fontSize: 12, width: 70 }}>Style</span>
              <select
                data-testid="inspector-rep-mode"
                value={active.appearance.representation}
                disabled={!active.appearance.representationEnabled}
                style={{ ...selectStyle, flex: 1 }}
                onChange={(e) =>
                  updateAppearance({ representation: e.target.value as RepresentationMode })
                }
              >
                {(Object.entries(REP_LABELS) as [RepresentationMode, string][]).map(
                  ([v, label]) => (
                    <option key={v} value={v}>
                      {label}
                    </option>
                  ),
                )}
              </select>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 12, width: 80 }}>
                Size {active.appearance.scale.toFixed(2)}
              </span>
              <input
                data-testid="inspector-scale"
                type="range"
                min={0.1}
                max={2}
                step={0.05}
                value={active.appearance.scale}
                style={{ flex: 1 }}
                onChange={(e) => updateAppearance({ scale: Number(e.target.value) })}
              />
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 12, width: 80 }}>
                Opacity {active.appearance.opacity.toFixed(2)}
              </span>
              <input
                data-testid="inspector-opacity"
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={active.appearance.opacity}
                disabled={!active.appearance.visible}
                style={{ flex: 1 }}
                onChange={(e) => updateAppearance({ opacity: Number(e.target.value) })}
              />
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                data-testid="inspector-visible"
                type="checkbox"
                checked={active.appearance.visible}
                onChange={(e) => updateAppearance({ visible: e.target.checked })}
              />
              <span style={{ fontSize: 12 }}>Visible</span>
            </div>
          </div>

          <button
            data-testid="inspector-open-editor"
            onClick={() => setMode("editor")}
            style={{ ...selectStyle, cursor: "pointer", alignSelf: "flex-start" }}
          >
            Open generated nodes in Editor →
          </button>
        </>
      )}
    </div>
  );
}
