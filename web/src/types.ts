export interface MeshPrepParams {
  coplanar_angle_deg: number;
  target_triangles: number;
  min_edge_ratio: number;
}

export interface MeshStats {
  raw_vertices: number;
  raw_triangles: number;
  welded_vertices: number;
  cleaned_triangles: number;
  active_vertices: number;
  active_edges: number;
  dropped_coplanar_edges: number;
  connected_components: number;
  maxwell_rigid: boolean;
  bbox_min: [number, number, number];
  bbox_max: [number, number, number];
  bbox_size: [number, number, number];
}

export interface PreparedGraph {
  vertices: [number, number, number][];
  normals: [number, number, number][];
  edges: [number, number][];
  triangles: [number, number, number][];
  stats: MeshStats;
}

export type JointStyle = 'female_socket' | 'male_plug';
export type TubeProfile = 'round' | 'square';

export interface FrameParams {
  target_size_mm: number;
  pipe_od_mm: number;
  pipe_id_mm: number;
  joint_style: JointStyle;
  tube_profile: TubeProfile;
  fit_clearance_mm: number;
  wall_thickness_mm: number;
  engagement_depth_mm: number;
  fillet_radius_mm: number;
  extra_clearance_mm: number;
  fastener_hole_mm: number;
  crush_rib_count: number;
  crush_rib_height_mm: number;
  template_mode: boolean;
  enable_closing_sockets: boolean;
  closing_edge_indices: number[];
  merge_short_edges: boolean;
  enable_labels: boolean;
  enable_branch1_ring: boolean;
  enable_flat_base: boolean;
  printer_bed_mm: number;
  cut_group_tolerance_mm: number;
  stock_length_mm: number;
  saw_kerf_mm: number;
  voxel_size_mm: number;
  excluded_vertices: number[];
  excluded_edges: [number, number][];
}

export interface BranchSpec {
  branch_index: number;
  edge_index: number;
  target_connector_id: string;
  target_branch_index: number;
  origin_offset: [number, number, number];
  dir: [number, number, number];
  label_dir: [number, number, number];
  stop_offset_mm: number;
  sleeve_tip_mm: number;
  min_sibling_angle_deg: number;
  is_closing_socket: boolean;
  label_text: string;
}

export interface ConnectorSpec {
  index: number;
  id: string;
  template_id: string;
  template_count: number;
  is_template_canonical: boolean;
  chirality: 'achiral' | 'L' | 'R';
  print_id: string;
  position: [number, number, number];
  outward_normal: [number, number, number];
  bridge_nodes: [number, number, number][];
  bridge_segments: [number, number][];
  source_vertex_indices: number[];
  branches: BranchSpec[];
  min_angle_deg: number;
  max_radius_mm: number;
  approx_span_mm: number;
  status: 'ok' | 'warn' | 'error';
}

export interface TemplateGroupSummary {
  template_id: string;
  chirality: 'achiral' | 'L' | 'R';
  degree: number;
  count: number;
  canonical_connector_idx: number;
  member_ids: string[];
}

export interface SolvedEdge {
  index: number;
  id: string;
  from_connector_idx: number;
  from_connector_id: string;
  from_print_id: string;
  from_branch: number;
  to_connector_idx: number;
  to_connector_id: string;
  to_print_id: string;
  to_branch: number;
  raw_length_mm: number;
  cut_length_mm: number;
  sleeve_gap_mm: number;
  from_offset_mm: number;
  to_offset_mm: number;
  cut_group: string;
  assembly_step: number;
  is_closing_strut: boolean;
  uses_closing_socket: boolean;
  edge_normal: [number, number, number];
  status: 'ok' | 'warn' | 'error';
  status_note: string;
}

export interface CutGroup {
  group_id: string;
  nominal_length_mm: number;
  min_length_mm: number;
  max_length_mm: number;
  count: number;
  edge_ids: string[];
}

export interface StockPipePlan {
  pipe_index: number;
  cuts_mm: number[];
  edge_ids: string[];
  used_mm: number;
  waste_mm: number;
}

export interface AssemblyStep {
  step: number;
  edge_index: number;
  new_connectors: number[];
  is_closing_strut: boolean;
}

export interface StabilityReport {
  center_of_mass_mm: [number, number, number];
  support_polygon_xy: [number, number][];
  ground_contact_count: number;
  is_stable: boolean;
  stability_margin_mm: number;
}

export interface Diagnostic {
  severity: 'error' | 'warn' | 'info';
  code: string;
  message: string;
  connector_indices: number[];
  edge_indices: number[];
}

export interface FrameSummary {
  connector_count: number;
  unique_template_count: number;
  merged_bridge_count: number;
  closing_socket_edge_count: number;
  edge_count: number;
  total_cut_length_mm: number;
  stock_pipes_needed: number;
  total_waste_mm: number;
  min_cut_length_mm: number;
  max_cut_length_mm: number;
  min_branch_angle_deg: number;
  error_count: number;
  warning_count: number;
  physical_size_mm: [number, number, number];
  maxwell_rigid: boolean;
}

export interface SolvedFrame {
  connectors: ConnectorSpec[];
  template_groups: TemplateGroupSummary[];
  edges: SolvedEdge[];
  cut_groups: CutGroup[];
  stock_plan: StockPipePlan[];
  assembly_steps: AssemblyStep[];
  stability: StabilityReport;
  diagnostics: Diagnostic[];
  summary: FrameSummary;
}
