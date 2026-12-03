/** Stub type declarations for megane-wasm (used by TypeDoc when WASM is not built). */
export default function init(): Promise<void>;
export function parse_pdb(text: string): any;
export function parse_gro(text: string): any;
export function parse_xyz(text: string): any;
export function parse_mol(text: string): any;
export function parse_cif(text: string): any;
export function parse_lammps_data(text: string): any;
export function infer_bonds_distance(
  positions: Float32Array,
  elements: Uint8Array,
  n_atoms: number,
  scale: number,
  override_elements: Uint8Array,
  override_radii: Float32Array,
  metal_metal: boolean,
  vdw_radii: boolean
): any;
export function parse_xtc_file(data: Uint8Array): any;
export function parse_top_bonds(text: string, n_atoms: number): any;
export function parse_top_bonds_with_includes(text: string, include_files: Record<string, string>, n_atoms: number): any;
export function parse_pdb_bonds(text: string, n_atoms: number): any;
export function extract_labels(text: string, format: string): string;
