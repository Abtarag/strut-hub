import type { FrameParams, MeshPrepParams, TubeProfile } from './types';

export interface TubePreset {
  id: string;
  name: string;
  profile: TubeProfile;
  pipe_od_mm: number;
  pipe_id_mm: number;
  wall_thickness_mm: number;
  engagement_depth_mm: number;
  fillet_radius_mm: number;
  stock_length_mm: number;
}

export const TUBE_PRESETS: TubePreset[] = [
  {
    id: 'pvc-half-sch40',
    name: '1/2" Sch 40 PVC (21.34 mm OD)',
    profile: 'round',
    pipe_od_mm: 21.34,
    pipe_id_mm: 15.80,
    wall_thickness_mm: 3.2,
    engagement_depth_mm: 26.0,
    fillet_radius_mm: 6.5,
    stock_length_mm: 3048.0,
  },
  {
    id: 'pvc-3qtr-sch40',
    name: '3/4" Sch 40 PVC (26.67 mm OD)',
    profile: 'round',
    pipe_od_mm: 26.67,
    pipe_id_mm: 20.93,
    wall_thickness_mm: 3.6,
    engagement_depth_mm: 32.0,
    fillet_radius_mm: 8.0,
    stock_length_mm: 3048.0,
  },
  {
    id: 'emt-half',
    name: '1/2" EMT Steel Conduit (17.93 mm OD)',
    profile: 'round',
    pipe_od_mm: 17.93,
    pipe_id_mm: 15.80,
    wall_thickness_mm: 3.0,
    engagement_depth_mm: 24.0,
    fillet_radius_mm: 5.8,
    stock_length_mm: 3048.0,
  },
  {
    id: 'pvc-20mm',
    name: '20 mm Metric PVC Conduit',
    profile: 'round',
    pipe_od_mm: 20.0,
    pipe_id_mm: 16.4,
    wall_thickness_mm: 3.0,
    engagement_depth_mm: 25.0,
    fillet_radius_mm: 6.0,
    stock_length_mm: 2000.0,
  },
  {
    id: 'pvc-16mm',
    name: '16 mm Metric PVC / Electrical Pipe',
    profile: 'round',
    pipe_od_mm: 16.0,
    pipe_id_mm: 13.0,
    wall_thickness_mm: 2.8,
    engagement_depth_mm: 22.0,
    fillet_radius_mm: 5.2,
    stock_length_mm: 2000.0,
  },
  {
    id: 'dowel-half-in',
    name: '1/2" Wooden Dowel (12.7 mm OD)',
    profile: 'round',
    pipe_od_mm: 12.7,
    pipe_id_mm: 8.0,
    wall_thickness_mm: 2.6,
    engagement_depth_mm: 20.0,
    fillet_radius_mm: 4.5,
    stock_length_mm: 1219.0,
  },
  {
    id: 'dowel-10mm',
    name: '10 mm Wooden Dowel / Carbon Rod',
    profile: 'round',
    pipe_od_mm: 10.0,
    pipe_id_mm: 7.0,
    wall_thickness_mm: 2.5,
    engagement_depth_mm: 18.0,
    fillet_radius_mm: 4.0,
    stock_length_mm: 1000.0,
  },
  {
    id: 'sq-20mm-alu',
    name: '20×20 mm Square Tubing / 2020 Extrusion',
    profile: 'square',
    pipe_od_mm: 20.0,
    pipe_id_mm: 16.8,
    wall_thickness_mm: 3.2,
    engagement_depth_mm: 26.0,
    fillet_radius_mm: 6.5,
    stock_length_mm: 2000.0,
  },
  {
    id: 'sq-1in-alu',
    name: '1"×1" Square Tube / Wood Strip (25.4 mm)',
    profile: 'square',
    pipe_od_mm: 25.4,
    pipe_id_mm: 22.0,
    wall_thickness_mm: 3.5,
    engagement_depth_mm: 30.0,
    fillet_radius_mm: 7.5,
    stock_length_mm: 2438.0,
  },
  {
    id: 'sq-15mm-wood',
    name: '15×15 mm Square Hardwood Dowel',
    profile: 'square',
    pipe_od_mm: 15.0,
    pipe_id_mm: 11.5,
    wall_thickness_mm: 2.8,
    engagement_depth_mm: 22.0,
    fillet_radius_mm: 5.0,
    stock_length_mm: 1200.0,
  },
];

export const SAMPLE_MODELS: { id: string; label: string; targetSizeMm: number; coplanarDeg: number }[] = [
  { id: 'geodesic_dome', label: 'Geodesic Dome (2V)', targetSizeMm: 2200, coplanarDeg: 0.5 },
  { id: 'icosahedron', label: 'Icosahedron Sphere', targetSizeMm: 1400, coplanarDeg: 1.0 },
  { id: 'faceted_vase', label: 'Faceted Pavilion Lantern', targetSizeMm: 1600, coplanarDeg: 1.0 },
  { id: 'pyramid', label: 'Square Pyramid Frame', targetSizeMm: 1200, coplanarDeg: 2.0 },
  { id: 'cube', label: 'Architectural Cube', targetSizeMm: 1000, coplanarDeg: 2.0 },
  { id: 'octahedron', label: 'Octahedron Crystal', targetSizeMm: 1100, coplanarDeg: 1.0 },
];

export const DEFAULT_PREP_PARAMS: MeshPrepParams = {
  coplanar_angle_deg: 1.0,
  target_triangles: 0,
  min_edge_ratio: 0.0,
};

export const DEFAULT_FRAME_PARAMS: FrameParams = {
  target_size_mm: 1400,
  pipe_od_mm: 21.34,
  pipe_id_mm: 15.80,
  joint_style: 'female_socket',
  tube_profile: 'round',
  fit_clearance_mm: 0.30,
  wall_thickness_mm: 3.2,
  engagement_depth_mm: 26.0,
  fillet_radius_mm: 6.5,
  extra_clearance_mm: 1.0,
  fastener_hole_mm: 0.0,
  crush_rib_count: 4,
  crush_rib_height_mm: 0.35,
  template_mode: false,
  enable_closing_sockets: false,
  closing_edge_indices: [],
  merge_short_edges: false,
  enable_labels: true,
  enable_branch1_ring: true,
  enable_flat_base: true,
  printer_bed_mm: 220.0,
  cut_group_tolerance_mm: 0.5,
  stock_length_mm: 3048.0,
  saw_kerf_mm: 3.0,
  voxel_size_mm: 0.0,
  excluded_vertices: [],
  excluded_edges: [],
};
