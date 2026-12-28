import { zipSync, strToU8 } from 'fflate';

export interface IndexedStlMesh {
  name: string;
  vertices: Float32Array; // 3 * vertexCount (shifted so minX=0, minY=0, minZ=0)
  triangles: Uint32Array; // 3 * triCount
  sizeX: number;
  sizeY: number;
  sizeZ: number;
}

export interface PlateItemSpec {
  meshKey: string;
  displayName: string;
  quantity: number;
}

export interface GeneratedPlate {
  plateIndex: number;
  filename: string;
  partCount: number;
  partNames: string[];
  bytes: Uint8Array;
}

/**
 * Convert binary STL bytes (already Z-up, resting on Z=0 from Rust SDF mesher)
 * into a deduplicated indexed mesh shifted so its local AABB starts at (0, 0, 0).
 */
export function binaryStlToIndexedMesh(name: string, stlBytes: Uint8Array): IndexedStlMesh {
  const view = new DataView(stlBytes.buffer, stlBytes.byteOffset, stlBytes.byteLength);
  const triCount = view.getUint32(80, true);

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  // Pass 1: find AABB
  let off = 84;
  for (let i = 0; i < triCount; i++) {
    off += 12; // normal
    for (let v = 0; v < 3; v++) {
      const x = view.getFloat32(off, true);
      const y = view.getFloat32(off + 4, true);
      const z = view.getFloat32(off + 8, true);
      off += 12;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    off += 2;
  }

  // Pass 2: deduplicate vertices cleanly via quantized key (0.001 mm)
  const vertMap = new Map<string, number>();
  const vertList: number[] = [];
  const triangles = new Uint32Array(triCount * 3);

  off = 84;
  for (let i = 0; i < triCount; i++) {
    off += 12;
    for (let v = 0; v < 3; v++) {
      const x = view.getFloat32(off, true) - minX;
      const y = view.getFloat32(off + 4, true) - minY;
      const z = view.getFloat32(off + 8, true) - minZ;
      off += 12;

      const key = `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`;
      let idx = vertMap.get(key);
      if (idx === undefined) {
        idx = vertList.length / 3;
        vertMap.set(key, idx);
        vertList.push(x, y, z);
      }
      triangles[i * 3 + v] = idx;
    }
    off += 2;
  }

  return {
    name,
    vertices: new Float32Array(vertList),
    triangles,
    sizeX: Math.max(0.1, maxX - minX),
    sizeY: Math.max(0.1, maxY - minY),
    sizeZ: Math.max(0.1, maxZ - minZ),
  };
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const CONTENT_TYPES_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
</Types>
`;

const RELS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
</Relationships>
`;

interface PlacedInstance {
  meshKey: string;
  tx: number;
  ty: number;
  label: string;
}

/**
 * Build a single spec-compliant 3MF package (millimeter units, named objects, instanced geometry).
 */
function build3mfBytes(
  usedMeshes: Map<string, IndexedStlMesh>,
  placements: PlacedInstance[],
): Uint8Array {
  const objectIdMap = new Map<string, number>();
  let nextObjId = 1;

  const chunks: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>\n`,
    `<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n`,
    `  <metadata name="Application">StrutHub</metadata>\n`,
    `  <resources>\n`,
  ];

  for (const [key, mesh] of usedMeshes) {
    const objId = nextObjId++;
    objectIdMap.set(key, objId);
    chunks.push(`    <object id="${objId}" name="${escapeXml(mesh.name)}" type="model">\n`);
    chunks.push(`      <mesh>\n`);
    chunks.push(`        <vertices>\n`);
    const vCount = mesh.vertices.length / 3;
    const vLines: string[] = new Array(vCount);
    for (let i = 0; i < vCount; i++) {
      const x = mesh.vertices[i * 3].toFixed(3);
      const y = mesh.vertices[i * 3 + 1].toFixed(3);
      const z = mesh.vertices[i * 3 + 2].toFixed(3);
      vLines[i] = `          <vertex x="${x}" y="${y}" z="${z}"/>\n`;
    }
    chunks.push(vLines.join(''));
    chunks.push(`        </vertices>\n`);
    chunks.push(`        <triangles>\n`);
    const tCount = mesh.triangles.length / 3;
    const tLines: string[] = new Array(tCount);
    for (let i = 0; i < tCount; i++) {
      tLines[i] = `          <triangle v1="${mesh.triangles[i * 3]}" v2="${mesh.triangles[i * 3 + 1]}" v3="${mesh.triangles[i * 3 + 2]}"/>\n`;
    }
    chunks.push(tLines.join(''));
    chunks.push(`        </triangles>\n`);
    chunks.push(`      </mesh>\n`);
    chunks.push(`    </object>\n`);
  }

  chunks.push(`  </resources>\n`);
  chunks.push(`  <build>\n`);
  for (const p of placements) {
    const objId = objectIdMap.get(p.meshKey);
    if (objId === undefined) continue;
    // Standard 3MF 3x4 row-major affine matrix (identity rotation + translation tx, ty, 0)
    const transform = `1 0 0 0 1 0 0 0 1 ${p.tx.toFixed(2)} ${p.ty.toFixed(2)} 0`;
    chunks.push(`    <item objectid="${objId}" transform="${transform}"/>\n`);
  }
  chunks.push(`  </build>\n`);
  chunks.push(`</model>\n`);

  const modelXml = chunks.join('');
  return zipSync(
    {
      '[Content_Types].xml': strToU8(CONTENT_TYPES_XML),
      '_rels/.rels': strToU8(RELS_XML),
      '3D/3dmodel.model': strToU8(modelXml),
    },
    { level: 6 },
  );
}

/**
 * Build a single-part .3mf file (millimeters, named object, centered on the bed).
 */
export function buildSingle3mf(name: string, stlBytes: Uint8Array, bedSizeMm: number): Uint8Array {
  const mesh = binaryStlToIndexedMesh(name, stlBytes);
  const map = new Map<string, IndexedStlMesh>([[name, mesh]]);
  const tx = Math.max(0, (bedSizeMm - mesh.sizeX) * 0.5);
  const ty = Math.max(0, (bedSizeMm - mesh.sizeY) * 0.5);
  return build3mfBytes(map, [{ meshKey: name, tx, ty, label: name }]);
}

/**
 * Auto-nest all requested connectors (with quantities in Template Mode) onto virtual
 * `bedSizeMm x bedSizeMm` 3D-printer build plates using 2D shelf bin-packing with 6 mm spacing.
 */
export function buildNested3mfPlates(
  items: PlateItemSpec[],
  stlMap: Map<string, Uint8Array>,
  bedSizeMm: number,
  spacingMm = 6.0,
  marginMm = 8.0,
): GeneratedPlate[] {
  // Decode unique meshes once
  const decoded = new Map<string, IndexedStlMesh>();
  for (const item of items) {
    if (!decoded.has(item.meshKey)) {
      const stl = stlMap.get(item.meshKey);
      if (stl) {
        decoded.set(item.meshKey, binaryStlToIndexedMesh(item.displayName, stl));
      }
    }
  }

  // Expand into individual placement requests sorted tallest-first (best shelf packing density)
  const expanded: Array<{ meshKey: string; label: string; w: number; h: number }> = [];
  for (const item of items) {
    const mesh = decoded.get(item.meshKey);
    if (!mesh) continue;
    for (let q = 0; q < item.quantity; q++) {
      expanded.push({
        meshKey: item.meshKey,
        label: item.quantity > 1 ? `${item.displayName} #${q + 1}` : item.displayName,
        w: mesh.sizeX,
        h: mesh.sizeY,
      });
    }
  }
  expanded.sort((a, b) => b.h - a.h || b.w - a.w);

  const usable = Math.max(80, bedSizeMm - marginMm * 2);

  interface Shelf {
    y: number;
    height: number;
    cursorX: number;
  }
  interface PlateBuilder {
    shelves: Shelf[];
    usedY: number;
    placements: PlacedInstance[];
  }

  const plates: PlateBuilder[] = [];

  for (const part of expanded) {
    let placed = false;

    for (const plate of plates) {
      // Try existing shelf
      for (const shelf of plate.shelves) {
        const nextX = shelf.cursorX === 0 ? 0 : shelf.cursorX + spacingMm;
        if (nextX + part.w <= usable + 0.01 && part.h <= shelf.height + 0.01) {
          plate.placements.push({
            meshKey: part.meshKey,
            tx: marginMm + nextX,
            ty: marginMm + shelf.y,
            label: part.label,
          });
          shelf.cursorX = nextX + part.w;
          placed = true;
          break;
        }
      }
      if (placed) break;

      // Try opening a new shelf on this plate
      const nextY = plate.shelves.length === 0 ? 0 : plate.usedY + spacingMm;
      if (nextY + part.h <= usable + 0.01 && part.w <= usable + 0.01) {
        plate.shelves.push({ y: nextY, height: part.h, cursorX: part.w });
        plate.usedY = nextY + part.h;
        plate.placements.push({
          meshKey: part.meshKey,
          tx: marginMm,
          ty: marginMm + nextY,
          label: part.label,
        });
        placed = true;
        break;
      }
    }

    if (!placed) {
      // Start a fresh build plate (even if an oversized acute hub exceeds usable bed, place centered)
      const tx = part.w > usable ? Math.max(0, (bedSizeMm - part.w) * 0.5) : marginMm;
      const ty = part.h > usable ? Math.max(0, (bedSizeMm - part.h) * 0.5) : marginMm;
      plates.push({
        shelves: [{ y: 0, height: part.h, cursorX: part.w }],
        usedY: part.h,
        placements: [{ meshKey: part.meshKey, tx, ty, label: part.label }],
      });
    }
  }

  return plates.map((pl, idx) => {
    const usedMeshes = new Map<string, IndexedStlMesh>();
    for (const inst of pl.placements) {
      const m = decoded.get(inst.meshKey);
      if (m) usedMeshes.set(inst.meshKey, m);
    }
    const bytes = build3mfBytes(usedMeshes, pl.placements);
    return {
      plateIndex: idx + 1,
      filename: `plate_${idx + 1}_${pl.placements.length}pcs.3mf`,
      partCount: pl.placements.length,
      partNames: pl.placements.map((p) => p.label),
      bytes,
    };
  });
}
