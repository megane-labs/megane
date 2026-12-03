/**
 * Add Bond node.
 * Takes particle input and outputs bond data.
 * Supports bond sources: structure (from file), distance (covalent radii, as
 * ASE), topology file (.top / .psf).
 */

import type { NodeProps, Node } from "@xyflow/react";
import type { PipelineNodeData } from "../../pipeline/execute";
import type { AddBondParams } from "../../pipeline/types";
import { useScopedPipelineStore } from "../../stores/MeganeProvider";
import { NodeShell } from "./NodeShell";
import { TabSelector } from "../ui";
import { Field, FileDrop, FormStack, Section, SliderField } from "./form";
import {
  checkboxStyle,
  errorTextStyle,
  hintStyle,
  inputErrorStyle,
  inputStyle,
  nodeButtonStyle,
} from "./formStyles";
import { parseTopBonds, parsePsfBonds } from "../../parsers/structure";
import {
  BOND_SCALE_MAX,
  BOND_SCALE_MIN,
  DEFAULT_BOND_SCALE,
  DEFAULT_VDW_BOND_SCALE,
  VDW_BOND_SCALE_MAX,
  VDW_BOND_SCALE_MIN,
  bondRadiusTable,
  isValidBondRadius,
  type BondRadiusSet,
} from "../../parsers/inferBondsJS";
import { atomicNumberFromSymbol, getElementSymbol } from "../../constants";
import { isImeComposing } from "../../utils/ime";
import type { BondSource } from "../../types";
import { useRef, useCallback, useState, type CSSProperties } from "react";

const TOPOLOGY_ACCEPT = ".top,.psf";
const TOPOLOGY_EXTS = [".top", ".psf"];

const BOND_SCALE_STEP = 0.05;

const radiusInputStyle: CSSProperties = { ...inputStyle, width: 72, flex: "none" };
const rowStyle: CSSProperties = { display: "flex", gap: 6, alignItems: "center" };
const removeButtonStyle: CSSProperties = { ...nodeButtonStyle, width: "auto", flex: "none" };
const symbolStyle: CSSProperties = {
  width: 28,
  fontSize: 12,
  color: "var(--megane-text-body)",
};

/** Parse a radius typed by the user; null unless finite and positive. */
function parseRadius(text: string): number | null {
  const r = Number(text);
  return text.trim() !== "" && isValidBondRadius(r) ? r : null;
}

/**
 * Per-element radius overrides: one row per element (radius input + remove)
 * and a row to add another element. The placeholder shows the element's
 * covalent radius, the value an override replaces.
 */
function BondRadiiEditor({
  radii,
  radiusSet,
  onChange,
}: {
  radii: Record<string, number>;
  radiusSet: BondRadiusSet;
  onChange: (radii: Record<string, number>) => void;
}) {
  const [symbol, setSymbol] = useState("");
  const [radius, setRadius] = useState("");
  const [error, setError] = useState<string | null>(null);
  const z = atomicNumberFromSymbol(symbol);

  const add = useCallback(() => {
    if (z === null) {
      setError(`Unknown element "${symbol.trim()}"`);
      return;
    }
    const r = parseRadius(radius);
    if (r === null) {
      setError("Radius must be a positive number");
      return;
    }
    onChange({ ...radii, [getElementSymbol(z)]: r });
    setSymbol("");
    setRadius("");
    setError(null);
  }, [z, symbol, radius, radii, onChange]);

  const remove = (el: string) => {
    const next = { ...radii };
    delete next[el];
    onChange(next);
  };

  return (
    <Section title="Element radii (Å)">
      {Object.entries(radii).map(([el, r]) => (
        // Keyed by the value too, so an outside change re-seeds the input.
        <div key={`${el}:${r}`} style={rowStyle} data-testid={`add-bond-radius-row-${el}`}>
          <span style={symbolStyle}>{el}</span>
          <input
            className="nodrag"
            type="number"
            min={0.01}
            step={0.01}
            defaultValue={r}
            aria-label={`${el} radius`}
            style={radiusInputStyle}
            onBlur={(event) => {
              const next = parseRadius(event.target.value);
              if (next !== null && next !== r) onChange({ ...radii, [el]: next });
              else event.target.value = String(r);
            }}
          />
          <button
            type="button"
            className="nodrag"
            aria-label={`Remove ${el} radius`}
            style={removeButtonStyle}
            onClick={() => remove(el)}
          >
            ×
          </button>
        </div>
      ))}
      <div style={rowStyle}>
        <input
          className="nodrag"
          value={symbol}
          placeholder="El"
          aria-label="Element"
          style={{ ...inputStyle, width: 48, flex: "none" }}
          onChange={(event) => {
            setSymbol(event.target.value);
            setError(null);
          }}
        />
        <input
          className="nodrag"
          type="number"
          min={0.01}
          step={0.01}
          value={radius}
          placeholder={z !== null ? bondRadiusTable(null, radiusSet)[z].toFixed(2) : "r (Å)"}
          aria-label="Radius"
          style={error ? { ...radiusInputStyle, ...inputErrorStyle } : radiusInputStyle}
          onChange={(event) => {
            setRadius(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !isImeComposing(event)) add();
          }}
        />
        <button type="button" className="nodrag" style={nodeButtonStyle} onClick={add}>
          Add
        </button>
      </div>
      {error && <div style={errorTextStyle}>{error}</div>}
      <div style={hintStyle}>
        {radiusSet === "vdw"
          ? "Bond when d ≤ (r₁ + r₂) × threshold; r is the van der Waals radius (the criterion used before covalent radii) unless set here."
          : "Bond when d ≤ (r₁ + r₂) × threshold; r is the covalent radius (Cordero 2008, as ASE) unless set here."}
      </div>
    </Section>
  );
}

export function AddBondNode({ id, data }: NodeProps<Node<PipelineNodeData>>) {
  const updateNodeParams = useScopedPipelineStore((s) => s.updateNodeParams);
  const params = data.params as AddBondParams;
  const radiusSet: BondRadiusSet = params.bondRadiusSet ?? "covalent";
  const inputRef = useRef<HTMLInputElement>(null);

  const handleTopologyFile = useCallback(
    async (file: File) => {
      const lower = file.name.toLowerCase();
      if (!TOPOLOGY_EXTS.some((ext) => lower.endsWith(ext))) return;
      const text = await file.text();
      // Parse with max n_atoms; executor filters to actual atom count
      const bondIndices = lower.endsWith(".psf")
        ? await parsePsfBonds(text, 0xffffffff)
        : await parseTopBonds(text, 0xffffffff);
      updateNodeParams(id, {
        bondSource: "file" as BondSource,
        bondFileName: file.name,
        bondFileData: bondIndices,
      });
    },
    [id, updateNodeParams],
  );

  const setBondRadii = useCallback(
    (bondRadii: Record<string, number>) => updateNodeParams(id, { bondRadii }),
    [id, updateNodeParams],
  );

  return (
    <NodeShell id={id} nodeType="add_bond" enabled={data.enabled}>
      <FormStack>
        <Field label="Source" group>
          <TabSelector<BondSource>
            size="compact"
            options={[
              { value: "structure", label: "File" },
              { value: "distance", label: "Distance" },
              { value: "file", label: "Topology" },
            ]}
            value={params.bondSource}
            onChange={(v) => updateNodeParams(id, { bondSource: v })}
          />
        </Field>
        {params.bondSource === "distance" && (
          <>
            <Field label="Radii" group>
              <TabSelector<BondRadiusSet>
                size="compact"
                ariaLabel="Bond radii"
                testIdFor={(v) => `add-bond-radius-set-${v}`}
                options={[
                  { value: "covalent", label: "Covalent" },
                  { value: "vdw", label: "vdW (legacy)" },
                ]}
                value={radiusSet}
                onChange={(v) => updateNodeParams(id, { bondRadiusSet: v })}
              />
            </Field>
            {radiusSet === "vdw" ? (
              <SliderField
                label="Threshold"
                testId="add-bond-scale"
                min={VDW_BOND_SCALE_MIN}
                max={VDW_BOND_SCALE_MAX}
                step={BOND_SCALE_STEP}
                value={params.vdwScale ?? DEFAULT_VDW_BOND_SCALE}
                format={(v) => v.toFixed(2)}
                onChange={(v) => updateNodeParams(id, { vdwScale: v })}
              />
            ) : (
              <SliderField
                label="Threshold"
                testId="add-bond-scale"
                min={BOND_SCALE_MIN}
                max={BOND_SCALE_MAX}
                step={BOND_SCALE_STEP}
                value={params.bondScale ?? DEFAULT_BOND_SCALE}
                format={(v) => v.toFixed(2)}
                onChange={(v) => updateNodeParams(id, { bondScale: v })}
              />
            )}
            {radiusSet === "covalent" && (
              <Field label="Metal–metal">
                <input
                  type="checkbox"
                  className="nodrag"
                  data-testid="add-bond-metal-metal"
                  aria-label="Bond metal pairs"
                  checked={params.metalMetalBonds === true}
                  style={checkboxStyle}
                  onChange={(event) =>
                    updateNodeParams(id, { metalMetalBonds: event.target.checked })
                  }
                />
              </Field>
            )}
            <BondRadiiEditor
              radii={params.bondRadii ?? {}}
              radiusSet={radiusSet}
              onChange={setBondRadii}
            />
          </>
        )}
        {params.bondSource === "file" && (
          <FileDrop
            fileName={params.bondFileName}
            emptyText="No topology loaded"
            buttonLabel="Load .top / .psf..."
            onPick={() => inputRef.current?.click()}
            fileInput={
              <input
                ref={inputRef}
                type="file"
                accept={TOPOLOGY_ACCEPT}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleTopologyFile(file);
                  e.target.value = "";
                }}
                style={{ display: "none" }}
              />
            }
          />
        )}
      </FormStack>
    </NodeShell>
  );
}
