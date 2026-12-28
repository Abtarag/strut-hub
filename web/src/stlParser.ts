import * as THREE from 'three';

/**
 * Parse binary STL bytes produced by Rust WASM directly into a Three.js BufferGeometry.
 * Converts Z-up STL coordinates into Three.js Y-up coordinates (x, z, -y) so printed parts
 * rest flat on the Y=0 build plate grid.
 */
export function parseBinaryStlToGeometry(bytes: Uint8Array): {
  geometry: THREE.BufferGeometry;
  triangleCount: number;
  sizeMm: [number, number, number];
} {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const triCount = view.getUint32(80, true);
  const positions = new Float32Array(triCount * 9);
  const normals = new Float32Array(triCount * 9);

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  let offset = 84;
  for (let i = 0; i < triCount; i++) {
    const nx = view.getFloat32(offset, true);
    const ny = view.getFloat32(offset + 4, true);
    const nz = view.getFloat32(offset + 8, true);
    offset += 12;

    // Z-up -> Y-up mapping: (x, y, z) -> (x, z, -y)
    const tnx = nx;
    const tny = nz;
    const tnz = -ny;

    const base = i * 9;
    for (let v = 0; v < 3; v++) {
      const vx = view.getFloat32(offset, true);
      const vy = view.getFloat32(offset + 4, true);
      const vz = view.getFloat32(offset + 8, true);
      offset += 12;

      if (vx < minX) minX = vx;
      if (vy < minY) minY = vy;
      if (vz < minZ) minZ = vz;
      if (vx > maxX) maxX = vx;
      if (vy > maxY) maxY = vy;
      if (vz > maxZ) maxZ = vz;

      positions[base + v * 3] = vx;
      positions[base + v * 3 + 1] = vz;
      positions[base + v * 3 + 2] = -vy;

      normals[base + v * 3] = tnx;
      normals[base + v * 3 + 1] = tny;
      normals[base + v * 3 + 2] = tnz;
    }
    offset += 2; // attribute byte count
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.computeBoundingSphere();

  return {
    geometry,
    triangleCount: triCount,
    sizeMm: [
      Math.max(0, maxX - minX),
      Math.max(0, maxY - minY),
      Math.max(0, maxZ - minZ),
    ],
  };
}
