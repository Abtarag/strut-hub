import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { FrameParams, PreparedGraph, SolvedFrame } from '../types';

export type ScaleRefKind = 'none' | 'human' | 'chair' | 'desk' | 'can';

export interface AssemblySelectionCallbacks {
  onSelectConnector: (connectorIdx: number) => void;
  onSelectEdge: (edgeIdx: number) => void;
  onRestoreVertex?: (rawVertexIdx: number) => void;
  onRestoreEdge?: (edgePair: [number, number]) => void;
}

const COLOR_STRUT_OK = 0x3b6c9c;
const COLOR_STRUT_CLOSING = 0x0e8388; // Teal for Open-C drop-in closing struts
const COLOR_STRUT_WARN = 0xc9831e;
const COLOR_STRUT_ERR = 0xc63232;
const COLOR_STRUT_SELECTED = 0xd4551f;

const COLOR_HUB_OK = 0x343a44;
const COLOR_HUB_BRIDGE = 0x4f4678; // Distinct anodized slate-indigo for merged bridge hubs
const COLOR_HUB_WARN = 0xb57214;
const COLOR_HUB_ERR = 0xc22e2e;
const COLOR_HUB_SELECTED = 0xd4551f;

function toScene(v: [number, number, number]): THREE.Vector3 {
  return new THREE.Vector3(v[0], v[2], -v[1]);
}

export class AssemblyViewport {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private resizeObserver: ResizeObserver;
  private animId = 0;

  private rootGroup = new THREE.Group();
  private ghostGroup = new THREE.Group();
  private labelGroup = new THREE.Group();
  private stabilityGroup = new THREE.Group();
  private removedGroup = new THREE.Group();
  private scaleRefGroup = new THREE.Group();
  private gridHelper: THREE.GridHelper | null = null;

  private strutMeshes: THREE.Mesh[] = [];
  private connectorGroups: THREE.Group[] = [];
  private labelSprites: THREE.Sprite[] = [];
  private pickables: THREE.Object3D[] = [];
  private removedPickables: THREE.Object3D[] = [];

  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2();
  private pointerDownPos = { x: 0, y: 0 };

  private callbacks: AssemblySelectionCallbacks;
  private currentFrame: SolvedFrame | null = null;
  private selectedConnectorIdx = 0;
  private selectedEdgeIdx: number | null = null;
  private highlightedEdges: Set<number> | null = null;
  private highlightedConnectors: Set<number> | null = null;
  private highlightedEdgeColor = COLOR_STRUT_SELECTED;
  private assemblyStepFilter: number | null = null; // null = show full frame

  private showGhostMesh = true;
  private showLabels = true;
  private showXray = false;
  private showStability = false;
  private editMode = false;
  private scaleRefKind: ScaleRefKind = 'human';

  constructor(container: HTMLElement, callbacks: AssemblySelectionCallbacks) {
    this.container = container;
    this.callbacks = callbacks;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xf1efe9);

    const w = Math.max(container.clientWidth, 1);
    const h = Math.max(container.clientHeight, 1);
    this.camera = new THREE.PerspectiveCamera(42, w / h, 1, 50000);
    this.camera.position.set(1600, 1100, 1600);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(w, h);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxDistance = 25000;

    const hemi = new THREE.HemisphereLight(0xffffff, 0xd8d3c8, 1.05);
    this.scene.add(hemi);

    const key = new THREE.DirectionalLight(0xfffdf8, 1.15);
    key.position.set(1400, 2200, 1200);
    this.scene.add(key);

    const rim = new THREE.DirectionalLight(0xdce8f8, 0.55);
    rim.position.set(-1400, 900, -1300);
    this.scene.add(rim);

    this.scene.add(this.ghostGroup);
    this.scene.add(this.stabilityGroup);
    this.scene.add(this.rootGroup);
    this.scene.add(this.removedGroup);
    this.scene.add(this.scaleRefGroup);
    this.scene.add(this.labelGroup);

    this.renderer.domElement.addEventListener('pointerdown', this.onPointerDown);
    this.renderer.domElement.addEventListener('pointerup', this.onPointerUp);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);

    this.animate();
  }

  private resize(): void {
    const w = Math.max(this.container.clientWidth, 1);
    const h = Math.max(this.container.clientHeight, 1);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  private animate = (): void => {
    this.animId = requestAnimationFrame(this.animate);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  private onPointerDown = (e: PointerEvent): void => {
    this.pointerDownPos = { x: e.clientX, y: e.clientY };
  };

  private onPointerUp = (e: PointerEvent): void => {
    const dx = e.clientX - this.pointerDownPos.x;
    const dy = e.clientY - this.pointerDownPos.y;
    if (dx * dx + dy * dy > 25) return;

    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.pointer, this.camera);
    const targets = this.editMode
      ? [...this.pickables, ...this.removedPickables]
      : this.pickables;
    const hits = this.raycaster.intersectObjects(targets, false);
    if (hits.length === 0) return;

    const hitData = hits[0].object.userData;
    if (hitData.kind === 'removed_vertex') {
      this.callbacks.onRestoreVertex?.(hitData.vertexIndex as number);
    } else if (hitData.kind === 'removed_edge') {
      this.callbacks.onRestoreEdge?.(hitData.edgePair as [number, number]);
    } else if (hitData.kind === 'connector') {
      this.setSelection(hitData.index as number, null);
      this.callbacks.onSelectConnector(hitData.index as number);
    } else if (hitData.kind === 'edge') {
      this.setSelection(this.selectedConnectorIdx, hitData.index as number);
      this.callbacks.onSelectEdge(hitData.index as number);
    }
  };

  setEditMode(enabled: boolean): void {
    this.editMode = enabled;
    this.removedGroup.visible = enabled;
    this.renderer.domElement.style.cursor = enabled ? 'crosshair' : 'grab';
  }

  setDisplayOptions(opts: {
    ghost?: boolean;
    labels?: boolean;
    xray?: boolean;
    stability?: boolean;
  }): void {
    if (opts.ghost !== undefined) {
      this.showGhostMesh = opts.ghost;
      this.ghostGroup.visible = this.showGhostMesh;
    }
    if (opts.labels !== undefined) {
      this.showLabels = opts.labels;
      this.labelGroup.visible = this.showLabels;
    }
    if (opts.stability !== undefined) {
      this.showStability = opts.stability;
      this.stabilityGroup.visible = this.showStability;
    }
    if (opts.xray !== undefined) {
      this.showXray = opts.xray;
      this.applyHighlightColors();
    }
  }

  setAssemblyStep(step: number | null): void {
    this.assemblyStepFilter = step;
    this.applyHighlightColors();
  }

  setScaleRef(kind: ScaleRefKind): void {
    this.scaleRefKind = kind;
    this.rebuildScaleReference();
  }

  updateFrame(
    graph: PreparedGraph,
    frame: SolvedFrame,
    params: FrameParams,
    refitCamera: boolean,
  ): void {
    this.currentFrame = frame;
    this.clearSceneGroups();

    const isSquare = params.tube_profile === 'square';
    const isMale = params.joint_style === 'male_plug';
    const pipeR = params.pipe_od_mm * 0.5;
    const ribRelief = !isMale && params.crush_rib_count > 0 ? params.crush_rib_height_mm : 0;
    const sleeveR = isMale
      ? pipeR
      : (params.pipe_od_mm + params.fit_clearance_mm) * 0.5 + ribRelief + params.wall_thickness_mm;

    // 1. Calibrated ground drafting grid
    const maxDim = Math.max(...frame.summary.physical_size_mm, 500);
    const gridSpan = Math.ceil((maxDim * 1.9) / 200) * 200;
    const divisions = Math.min(40, Math.max(10, Math.round(gridSpan / 100)));
    this.gridHelper = new THREE.GridHelper(gridSpan, divisions, 0xcac6bc, 0xe0ddd5);
    this.gridHelper.position.y = -0.5;
    this.scene.add(this.gridHelper);

    // 2. Translucent ghost original surface (opening up faces touching removed hubs or edges!)
    const excludedSet = new Set(params.excluded_vertices ?? []);
    const excludedEdgeKeys = new Set<string>(
      (params.excluded_edges ?? []).map(([a, b]) => (a < b ? `${a}:${b}` : `${b}:${a}`)),
    );
    const hasExcludedEdge = (a: number, b: number) =>
      excludedEdgeKeys.has(a < b ? `${a}:${b}` : `${b}:${a}`);

    if (graph.vertices.length > 0) {
      let bminX = Infinity, bminY = Infinity, bminZ = Infinity;
      let bmaxX = -Infinity, bmaxY = -Infinity, bmaxZ = -Infinity;
      for (const v of graph.vertices) {
        if (v[0] < bminX) bminX = v[0];
        if (v[1] < bminY) bminY = v[1];
        if (v[2] < bminZ) bminZ = v[2];
        if (v[0] > bmaxX) bmaxX = v[0];
        if (v[1] > bmaxY) bmaxY = v[1];
        if (v[2] > bmaxZ) bmaxZ = v[2];
      }
      const rawMax = Math.max(bmaxX - bminX, bmaxY - bminY, bmaxZ - bminZ, 1e-5);
      const scale = Math.max(params.target_size_mm, 20) / rawMax;
      const cx = (bminX + bmaxX) * 0.5;
      const cy = (bminY + bmaxY) * 0.5;

      if (graph.triangles.length > 0) {
        const activeTris = graph.triangles.filter(
          (tri) =>
            !excludedSet.has(tri[0]) &&
            !excludedSet.has(tri[1]) &&
            !excludedSet.has(tri[2]) &&
            !hasExcludedEdge(tri[0], tri[1]) &&
            !hasExcludedEdge(tri[1], tri[2]) &&
            !hasExcludedEdge(tri[2], tri[0]),
        );
        if (activeTris.length > 0) {
          const posArr = new Float32Array(activeTris.length * 9);
          for (let i = 0; i < activeTris.length; i++) {
            const tri = activeTris[i];
            for (let k = 0; k < 3; k++) {
              const rv = graph.vertices[tri[k]];
              const sx = (rv[0] - cx) * scale;
              const sy = (rv[1] - cy) * scale;
              const sz = (rv[2] - bminZ) * scale;
              const pt = toScene([sx, sy, sz]);
              posArr[i * 9 + k * 3] = pt.x;
              posArr[i * 9 + k * 3 + 1] = pt.y;
              posArr[i * 9 + k * 3 + 2] = pt.z;
            }
          }
          const ghostGeo = new THREE.BufferGeometry();
          ghostGeo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
          ghostGeo.computeVertexNormals();
          const ghostMat = new THREE.MeshStandardMaterial({
            color: 0xffffff,
            roughness: 0.9,
            metalness: 0.0,
            transparent: true,
            opacity: 0.25,
            side: THREE.DoubleSide,
            depthWrite: false,
          });
          this.ghostGroup.add(new THREE.Mesh(ghostGeo, ghostMat));
        }
        this.ghostGroup.visible = this.showGhostMesh;
      }

      // Render clickable ghosted restore markers at removed vertex locations (visible in Edit Mode)
      if (excludedSet.size > 0) {
        const markerGeo = new THREE.SphereGeometry(Math.max(sleeveR * 1.45, maxDim * 0.018), 16, 12);
        const markerMat = new THREE.MeshBasicMaterial({
          color: 0xc22e2e,
          transparent: true,
          opacity: 0.34,
          wireframe: true,
        });
        for (const vi of excludedSet) {
          const rv = graph.vertices[vi];
          if (!rv) continue;
          const pt = toScene([(rv[0] - cx) * scale, (rv[1] - cy) * scale, (rv[2] - bminZ) * scale]);
          const orb = new THREE.Mesh(markerGeo, markerMat.clone());
          orb.position.copy(pt);
          orb.userData = { kind: 'removed_vertex', vertexIndex: vi };
          this.removedGroup.add(orb);
          this.removedPickables.push(orb);
        }
      }

      // Render clickable ghosted pipes at individually removed edges (visible in Edit Mode)
      if ((params.excluded_edges?.length ?? 0) > 0) {
        const upAxis = new THREE.Vector3(0, 1, 0);
        const edgeGhostGeo = new THREE.CylinderGeometry(1, 1, 1, 10, 1, false);
        const edgeGhostMat = new THREE.MeshBasicMaterial({
          color: 0xc22e2e,
          transparent: true,
          opacity: 0.26,
          wireframe: true,
        });
        const ghostR = Math.max(pipeR * 1.15, maxDim * 0.008);
        for (const [u, v] of params.excluded_edges) {
          if (excludedSet.has(u) || excludedSet.has(v)) continue;
          const vu = graph.vertices[u];
          const vv = graph.vertices[v];
          if (!vu || !vv) continue;
          const pa = toScene([(vu[0] - cx) * scale, (vu[1] - cy) * scale, (vu[2] - bminZ) * scale]);
          const pb = toScene([(vv[0] - cx) * scale, (vv[1] - cy) * scale, (vv[2] - bminZ) * scale]);
          const diff = new THREE.Vector3().subVectors(pb, pa);
          const len = diff.length();
          if (len < 1) continue;
          const ghostPipe = new THREE.Mesh(edgeGhostGeo, edgeGhostMat.clone());
          ghostPipe.position.copy(pa).addScaledVector(diff, 0.5);
          ghostPipe.quaternion.setFromUnitVectors(upAxis, diff.normalize());
          ghostPipe.scale.set(ghostR, len, ghostR);
          ghostPipe.userData = { kind: 'removed_edge', edgePair: [Math.min(u, v), Math.max(u, v)] };
          this.removedGroup.add(ghostPipe);
          this.removedPickables.push(ghostPipe);
        }
      }
      this.removedGroup.visible = this.editMode;
    }

    // 3. Build Ground Support Polygon & Center-of-Mass Plumb-Line Overlay
    this.buildStabilityOverlay(frame, maxDim);
    this.stabilityGroup.visible = this.showStability;

    const unitRound = new THREE.CylinderGeometry(1, 1, 1, 16, 1, false);
    const unitSquare = new THREE.BoxGeometry(2, 1, 2); // half-width 1 in X/Z -> matches cylinder radius 1!
    const unitStrutGeo = isSquare ? unitSquare : unitRound;
    const unitSphere = new THREE.SphereGeometry(1, 16, 12);
    const upVec = new THREE.Vector3(0, 1, 0);

    // Build an exact right-handed orientation whose local +Y matches `axisDir`
    // and local +X aligns with `faceHint` projected perpendicular to `axisDir`.
    const orientBeam = (axisDir: THREE.Vector3, faceHint?: [number, number, number]): THREE.Quaternion => {
      if (!isSquare || !faceHint) {
        return new THREE.Quaternion().setFromUnitVectors(upVec, axisDir);
      }
      const y = axisDir.clone().normalize();
      const hint = toScene(faceHint);
      const x = hint.sub(y.clone().multiplyScalar(hint.dot(y)));
      if (x.lengthSq() < 1e-6) {
        return new THREE.Quaternion().setFromUnitVectors(upVec, y);
      }
      x.normalize();
      const z = new THREE.Vector3().crossVectors(x, y).normalize();
      const m = new THREE.Matrix4().makeBasis(x, y, z);
      return new THREE.Quaternion().setFromRotationMatrix(m);
    };

    // 4. Render compensated cut tubes (struts)
    for (const edge of frame.edges) {
      const cA = frame.connectors[edge.from_connector_idx];
      const cB = frame.connectors[edge.to_connector_idx];
      const brA = cA.branches.find((b) => b.edge_index === edge.index);
      const brB = cB.branches.find((b) => b.edge_index === edge.index);

      const pA = toScene(cA.position).add(brA ? toScene(brA.origin_offset) : new THREE.Vector3());
      const pB = toScene(cB.position).add(brB ? toScene(brB.origin_offset) : new THREE.Vector3());

      const dir = new THREE.Vector3().subVectors(pB, pA);
      const totalLen = dir.length();
      if (totalLen < 1e-4) continue;
      const unitDir = dir.clone().divideScalar(totalLen);

      const startPt = pA.clone().addScaledVector(unitDir, edge.from_offset_mm);
      const endPt = pB.clone().addScaledVector(unitDir, -edge.to_offset_mm);
      const cutLen = Math.max(edge.cut_length_mm, 4.0);
      const midPt =
        edge.cut_length_mm > 2.0
          ? new THREE.Vector3().addVectors(startPt, endPt).multiplyScalar(0.5)
          : new THREE.Vector3().addVectors(pA, pB).multiplyScalar(0.5);

      const mat = new THREE.MeshStandardMaterial({
        color: COLOR_STRUT_OK,
        roughness: 0.42,
        metalness: 0.12,
      });
      const mesh = new THREE.Mesh(unitStrutGeo, mat);
      mesh.position.copy(midPt);
      mesh.quaternion.copy(orientBeam(unitDir, edge.edge_normal));
      mesh.scale.set(pipeR, Math.max(cutLen, 6), pipeR);
      mesh.userData = { kind: 'edge', index: edge.index };

      this.rootGroup.add(mesh);
      this.strutMeshes.push(mesh);
      this.pickables.push(mesh);
    }

    // 5. Render vertex connectors (including multi-node merged bridge hubs & male/female sleeves)
    const badgeScale = Math.max(maxDim * 0.045, sleeveR * 3.2);
    for (const conn of frame.connectors) {
      const grp = new THREE.Group();
      const pos = toScene(conn.position);
      grp.position.copy(pos);

      const hubMat = new THREE.MeshStandardMaterial({
        color: COLOR_HUB_OK,
        roughness: 0.52,
        metalness: 0.08,
      });

      const nodes = conn.bridge_nodes.length > 0 ? conn.bridge_nodes : [[0, 0, 0] as [number, number, number]];
      for (const n of nodes) {
        const core = new THREE.Mesh(unitSphere, hubMat);
        core.position.copy(toScene(n));
        core.scale.setScalar(sleeveR * 1.07);
        core.userData = { kind: 'connector', index: conn.index };
        grp.add(core);
        this.pickables.push(core);
      }

      // Render solid bridge beams connecting fused bridge nodes
      for (const [ia, ib] of conn.bridge_segments) {
        if (ia < nodes.length && ib < nodes.length) {
          const a = toScene(nodes[ia]);
          const b = toScene(nodes[ib]);
          const dv = new THREE.Vector3().subVectors(b, a);
          const dlen = dv.length();
          if (dlen > 0.1) {
            const beam = new THREE.Mesh(unitRound, hubMat);
            beam.position.copy(a).addScaledVector(dv, 0.5);
            beam.quaternion.setFromUnitVectors(upVec, dv.normalize());
            beam.scale.set(sleeveR * 0.95, dlen, sleeveR * 0.95);
            beam.userData = { kind: 'connector', index: conn.index };
            grp.add(beam);
            this.pickables.push(beam);
          }
        }
      }

      for (const br of conn.branches) {
        const bOrig = toScene(br.origin_offset);
        const bDir = toScene(br.dir).normalize();
        const shownLen = isMale ? br.stop_offset_mm : br.sleeve_tip_mm;
        const sleeve = new THREE.Mesh(unitStrutGeo, hubMat);
        sleeve.position.copy(bOrig).addScaledVector(bDir, shownLen * 0.5);
        sleeve.quaternion.copy(orientBeam(bDir, br.label_dir));
        sleeve.scale.set(sleeveR, Math.max(shownLen, 2.0), sleeveR);
        sleeve.userData = { kind: 'connector', index: conn.index };
        grp.add(sleeve);
        this.pickables.push(sleeve);
      }

      grp.userData = { kind: 'connector', index: conn.index, material: hubMat };
      this.rootGroup.add(grp);
      this.connectorGroups.push(grp);

      // Floating ID sprite
      const isBridge = conn.bridge_nodes.length > 1;
      const badgeLabel = params.template_mode
        ? `${conn.id}·${conn.template_id}`
        : isBridge
          ? `${conn.id}⚡`
          : conn.id;
      const sprite = this.createBadgeSprite(badgeLabel, false);
      const outDir = toScene(conn.outward_normal).normalize();
      sprite.position.copy(pos).addScaledVector(outDir, sleeveR * 2.4 + badgeScale * 0.35);
      sprite.scale.set(params.template_mode ? badgeScale * 1.25 : badgeScale, badgeScale * 0.54, 1);
      sprite.userData = { kind: 'connector', index: conn.index, id: badgeLabel };
      this.labelGroup.add(sprite);
      this.labelSprites.push(sprite);
    }

    this.labelGroup.visible = this.showLabels;
    this.selectedConnectorIdx = Math.min(this.selectedConnectorIdx, Math.max(0, frame.connectors.length - 1));
    this.applyHighlightColors();
    this.rebuildScaleReference();

    if (refitCamera) {
      this.fitCamera();
    }
  }

  private disposeGroupChildren(group: THREE.Group): void {
    while (group.children.length > 0) {
      const obj = group.children.pop()!;
      obj.traverse((child) => {
        if (child instanceof THREE.Mesh || child instanceof THREE.Line) {
          child.geometry.dispose();
          if (Array.isArray(child.material)) {
            child.material.forEach((m) => m.dispose());
          } else {
            child.material.dispose();
          }
        } else if (child instanceof THREE.Sprite) {
          child.material.map?.dispose();
          child.material.dispose();
        }
      });
    }
  }

  private rebuildScaleReference(): void {
    this.disposeGroupChildren(this.scaleRefGroup);
    if (this.scaleRefKind === 'none') return;

    const frameBox = new THREE.Box3().setFromObject(this.rootGroup);
    if (frameBox.isEmpty()) return;

    const modelGrp = new THREE.Group();
    let refHalfW = 220;
    let refHeight = 1750;
    let tagLabel = '1.75 m';

    if (this.scaleRefKind === 'human') {
      this.buildHumanFigure(modelGrp);
      refHalfW = 230;
      refHeight = 1750;
      tagLabel = '1.75 m';
    } else if (this.scaleRefKind === 'chair') {
      this.buildChairModel(modelGrp);
      refHalfW = 240;
      refHeight = 840;
      tagLabel = '0.84 m';
    } else if (this.scaleRefKind === 'desk') {
      this.buildDeskModel(modelGrp);
      refHalfW = 600;
      refHeight = 750;
      tagLabel = '0.75 m';
    } else if (this.scaleRefKind === 'can') {
      this.buildSodaCanModel(modelGrp);
      refHalfW = 40;
      refHeight = 122;
      tagLabel = '122 mm';
    }

    const frameSize = frameBox.getSize(new THREE.Vector3());
    const gap = Math.max(220, Math.min(460, Math.max(frameSize.x, frameSize.z) * 0.21));
    const px = frameBox.max.x + gap + refHalfW;
    const pz = frameBox.min.z + frameSize.z * 0.5;
    modelGrp.position.set(px, 0, pz);

    // Subtle grounded floor shadow disc beneath the reference object
    const disc = new THREE.Mesh(
      new THREE.CircleGeometry(refHalfW * 1.05, 32),
      new THREE.MeshBasicMaterial({
        color: 0x181a1f,
        transparent: true,
        opacity: 0.08,
        depthWrite: false,
      }),
    );
    disc.rotation.x = -Math.PI / 2;
    disc.position.y = 0.8;
    modelGrp.add(disc);

    // Crisp subtle vertical architectural height indicator + label tag
    const tickX = refHalfW + Math.max(30, refHeight * 0.055);
    const tickCap = Math.max(18, refHeight * 0.025);
    const lineMat = new THREE.LineBasicMaterial({
      color: 0x7c7870,
      transparent: true,
      opacity: 0.65,
    });
    const tickPts = [
      new THREE.Vector3(tickX - tickCap, 2, 0),
      new THREE.Vector3(tickX + tickCap, 2, 0),
      new THREE.Vector3(tickX, 2, 0),
      new THREE.Vector3(tickX, refHeight, 0),
      new THREE.Vector3(tickX - tickCap, refHeight, 0),
      new THREE.Vector3(tickX + tickCap, refHeight, 0),
    ];
    modelGrp.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(tickPts), lineMat));

    const tag = this.createScaleTagSprite(tagLabel);
    const tagH = Math.max(52, Math.min(180, refHeight * 0.125));
    tag.scale.set(tagH * 2.1, tagH, 1);
    tag.position.set(tickX + tagH * 1.15, refHeight * 0.54, 0);
    modelGrp.add(tag);

    this.scaleRefGroup.add(modelGrp);
  }

  private buildHumanFigure(parent: THREE.Group): void {
    // Sculptural matte architectural mannequin (exact 1750 mm / 5'9" tall, standing on y = 0)
    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0x9c988f,
      roughness: 0.72,
      metalness: 0.04,
    });
    const jointMat = new THREE.MeshStandardMaterial({
      color: 0x858178,
      roughness: 0.76,
      metalness: 0.05,
    });

    const addPart = (
      geo: THREE.BufferGeometry,
      x: number,
      y: number,
      z: number,
      mat: THREE.Material = bodyMat,
      rx = 0,
      rz = 0,
      sx = 1,
      sy = 1,
      sz = 1,
    ) => {
      const m = new THREE.Mesh(geo, mat);
      m.position.set(x, y, z);
      m.rotation.set(rx, 0, rz);
      m.scale.set(sx, sy, sz);
      parent.add(m);
    };

    // Feet & shoes (y = 0..70)
    addPart(new THREE.BoxGeometry(92, 62, 235), -98, 31, 32, jointMat);
    addPart(new THREE.BoxGeometry(92, 62, 235), 98, 31, 32, jointMat);

    // Lower legs (y = 65..465)
    addPart(new THREE.CylinderGeometry(58, 43, 400, 14), -98, 265, 0);
    addPart(new THREE.CylinderGeometry(58, 43, 400, 14), 98, 265, 0);

    // Knees (y = 465)
    addPart(new THREE.SphereGeometry(56, 12, 10), -98, 465, 4, jointMat);
    addPart(new THREE.SphereGeometry(56, 12, 10), 98, 465, 4, jointMat);

    // Upper legs (y = 465..885)
    addPart(new THREE.CylinderGeometry(76, 56, 420, 14), -94, 675, 0);
    addPart(new THREE.CylinderGeometry(76, 56, 420, 14), 94, 675, 0);

    // Pelvis / Hips (y = 860..1010)
    addPart(new THREE.CylinderGeometry(142, 152, 155, 16), 0, 938, 0, bodyMat, 0, 0, 1.08, 1, 0.7);

    // Torso / Chest (y = 1005..1435)
    addPart(new THREE.CylinderGeometry(182, 136, 430, 18), 0, 1220, 0, bodyMat, 0, 0, 1.08, 1, 0.66);

    // Shoulders
    addPart(new THREE.SphereGeometry(62, 12, 10), -204, 1390, 0, jointMat);
    addPart(new THREE.SphereGeometry(62, 12, 10), 204, 1390, 0, jointMat);

    // Upper arms (relaxed slight outward angle)
    addPart(new THREE.CylinderGeometry(48, 40, 315, 12), -226, 1235, 0, bodyMat, 0, -0.11);
    addPart(new THREE.CylinderGeometry(48, 40, 315, 12), 226, 1235, 0, bodyMat, 0, 0.11);

    // Forearms & hands
    addPart(new THREE.CylinderGeometry(38, 30, 295, 12), -254, 945, 12, bodyMat, 0.08, -0.06);
    addPart(new THREE.CylinderGeometry(38, 30, 295, 12), 254, 945, 12, bodyMat, 0.08, 0.06);
    addPart(new THREE.SphereGeometry(34, 10, 10), -262, 785, 22, jointMat, 0, 0, 0.85, 1.35, 0.75);
    addPart(new THREE.SphereGeometry(34, 10, 10), 262, 785, 22, jointMat, 0, 0, 0.85, 1.35, 0.75);

    // Neck (y = 1430..1520)
    addPart(new THREE.CylinderGeometry(50, 56, 95, 14), 0, 1475, 0, jointMat);

    // Sculpted ovoid head (y = 1520..1750 -> crown precisely at 1750 mm)
    addPart(new THREE.SphereGeometry(102, 18, 16), 0, 1635, 6, bodyMat, 0, 0, 0.88, 1.13, 0.96);
  }

  private buildChairModel(parent: THREE.Group): void {
    // Architectural dining chair: 450x450 mm seat at y = 450 mm, backrest to y = 840 mm
    const woodMat = new THREE.MeshStandardMaterial({
      color: 0xa49b8c,
      roughness: 0.68,
      metalness: 0.03,
    });
    const darkMat = new THREE.MeshStandardMaterial({
      color: 0x7c766b,
      roughness: 0.72,
      metalness: 0.05,
    });

    // Seat
    const seat = new THREE.Mesh(new THREE.BoxGeometry(450, 26, 440), woodMat);
    seat.position.set(0, 445, 0);
    parent.add(seat);

    // 4 tapered legs
    const legGeo = new THREE.CylinderGeometry(18, 13, 445, 12);
    const offsets: [number, number][] = [
      [-190, -185],
      [190, -185],
      [-190, 185],
      [190, 185],
    ];
    for (const [lx, lz] of offsets) {
      const leg = new THREE.Mesh(legGeo, darkMat);
      leg.position.set(lx, 222.5, lz);
      parent.add(leg);
    }

    // Backrest uprights + curved top rail reaching 840 mm
    for (const bx of [-190, 190]) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(16, 18, 395, 12), darkMat);
      post.position.set(bx, 642, -195);
      post.rotation.x = -0.06;
      parent.add(post);
    }
    const backRail = new THREE.Mesh(new THREE.BoxGeometry(420, 130, 22), woodMat);
    backRail.position.set(0, 770, -206);
    backRail.rotation.x = -0.06;
    parent.add(backRail);
  }

  private buildDeskModel(parent: THREE.Group): void {
    // Studio table / workbench: 1200 x 650 x 750 mm
    const topMat = new THREE.MeshStandardMaterial({
      color: 0xa69d8e,
      roughness: 0.65,
      metalness: 0.03,
    });
    const frameMat = new THREE.MeshStandardMaterial({
      color: 0x6f737a,
      roughness: 0.55,
      metalness: 0.2,
    });

    const top = new THREE.Mesh(new THREE.BoxGeometry(1200, 32, 650), topMat);
    top.position.set(0, 734, 0);
    parent.add(top);

    const legGeo = new THREE.BoxGeometry(42, 718, 42);
    for (const [lx, lz] of [
      [-545, -275],
      [545, -275],
      [-545, 275],
      [545, 275],
    ]) {
      const leg = new THREE.Mesh(legGeo, frameMat);
      leg.position.set(lx, 359, lz);
      parent.add(leg);
    }

    const stretcher = new THREE.Mesh(new THREE.BoxGeometry(1090, 24, 24), frameMat);
    stretcher.position.set(0, 160, -275);
    parent.add(stretcher);
  }

  private buildSodaCanModel(parent: THREE.Group): void {
    // Standard 355 ml beverage can: 66 mm OD x 122 mm tall
    const aluMat = new THREE.MeshStandardMaterial({
      color: 0xbec2c7,
      roughness: 0.32,
      metalness: 0.65,
    });
    const labelMat = new THREE.MeshStandardMaterial({
      color: 0xc25435,
      roughness: 0.45,
      metalness: 0.15,
    });

    const base = new THREE.Mesh(new THREE.CylinderGeometry(33, 27, 8, 28), aluMat);
    base.position.y = 4;
    parent.add(base);

    const body = new THREE.Mesh(new THREE.CylinderGeometry(33, 33, 102, 28), labelMat);
    body.position.y = 59;
    parent.add(body);

    const taper = new THREE.Mesh(new THREE.CylinderGeometry(27, 33, 10, 28), aluMat);
    taper.position.y = 115;
    parent.add(taper);

    const rim = new THREE.Mesh(new THREE.TorusGeometry(26.5, 1.8, 10, 28), aluMat);
    rim.rotation.x = Math.PI / 2;
    rim.position.y = 120.5;
    parent.add(rim);
  }

  private createScaleTagSprite(text: string): THREE.Sprite {
    const canvas = document.createElement('canvas');
    canvas.width = 220;
    canvas.height = 92;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    ctx.fillStyle = 'rgba(255, 255, 255, 0.86)';
    ctx.beginPath();
    ctx.roundRect(10, 14, 200, 64, 16);
    ctx.fill();

    ctx.strokeStyle = 'rgba(24, 26, 31, 0.18)';
    ctx.lineWidth = 3;
    ctx.stroke();

    ctx.fillStyle = '#3a3e47';
    ctx.font = '600 34px "IBM Plex Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 110, 47);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }),
    );
    sprite.renderOrder = 18;
    return sprite;
  }

  private buildStabilityOverlay(frame: SolvedFrame, maxDim: number): void {
    const stab = frame.stability;
    const colorHex = stab.is_stable ? 0x237447 : 0xc22e2e;

    // 1. Ground support polygon on Y = 1.5 mm
    if (stab.support_polygon_xy.length >= 3) {
      const shape = new THREE.Shape();
      stab.support_polygon_xy.forEach(([x, y], idx) => {
        // Shape sits in XY then rotates -90 deg on X -> (x, y) maps to (x, 0, -y) matching toScene!
        if (idx === 0) shape.moveTo(x, y);
        else shape.lineTo(x, y);
      });
      shape.closePath();

      const fillGeo = new THREE.ShapeGeometry(shape);
      fillGeo.rotateX(-Math.PI / 2);
      const fillMat = new THREE.MeshBasicMaterial({
        color: colorHex,
        transparent: true,
        opacity: 0.16,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const fillMesh = new THREE.Mesh(fillGeo, fillMat);
      fillMesh.position.y = 1.5;
      this.stabilityGroup.add(fillMesh);

      const ringPts = stab.support_polygon_xy.map(([x, y]) => new THREE.Vector3(x, 2.5, -y));
      ringPts.push(ringPts[0].clone());
      const outlineGeo = new THREE.BufferGeometry().setFromPoints(ringPts);
      const outlineMat = new THREE.LineBasicMaterial({ color: colorHex });
      this.stabilityGroup.add(new THREE.Line(outlineGeo, outlineMat));
    }

    // 2. Center of Mass 3D orb + vertical plumb line + ground projection ring
    const comPt = toScene(stab.center_of_mass_mm);
    const groundPt = new THREE.Vector3(comPt.x, 3.0, comPt.z);
    const orbR = Math.max(maxDim * 0.022, 16);

    const orb = new THREE.Mesh(
      new THREE.SphereGeometry(orbR, 20, 16),
      new THREE.MeshStandardMaterial({ color: colorHex, roughness: 0.3, metalness: 0.1 }),
    );
    orb.position.copy(comPt);
    this.stabilityGroup.add(orb);

    const plumbGeo = new THREE.BufferGeometry().setFromPoints([comPt, groundPt]);
    const plumbMat = new THREE.LineDashedMaterial({
      color: colorHex,
      dashSize: orbR * 0.9,
      gapSize: orbR * 0.5,
    });
    const plumb = new THREE.Line(plumbGeo, plumbMat);
    plumb.computeLineDistances();
    this.stabilityGroup.add(plumb);

    const targetRing = new THREE.Mesh(
      new THREE.RingGeometry(orbR * 0.75, orbR * 1.35, 32),
      new THREE.MeshBasicMaterial({ color: colorHex, side: THREE.DoubleSide }),
    );
    targetRing.rotation.x = -Math.PI / 2;
    targetRing.position.copy(groundPt);
    this.stabilityGroup.add(targetRing);
  }

  setSelection(connectorIdx: number, edgeIdx: number | null): void {
    this.selectedConnectorIdx = connectorIdx;
    this.selectedEdgeIdx = edgeIdx;
    this.highlightedEdges = null;
    this.highlightedConnectors = null;
    this.applyHighlightColors();
  }

  setHighlightedEdges(edgeIndices: number[] | null, colorHex = COLOR_STRUT_SELECTED): void {
    this.highlightedEdges = edgeIndices && edgeIndices.length > 0 ? new Set(edgeIndices) : null;
    this.highlightedEdgeColor = colorHex;
    if (this.highlightedEdges) {
      this.selectedEdgeIdx = null;
      this.highlightedConnectors = null;
    }
    this.applyHighlightColors();
  }

  setHighlightedConnectors(connectorIndices: number[] | null): void {
    this.highlightedConnectors =
      connectorIndices && connectorIndices.length > 0 ? new Set(connectorIndices) : null;
    if (this.highlightedConnectors) {
      this.highlightedEdges = null;
      this.selectedEdgeIdx = null;
    }
    this.applyHighlightColors();
  }

  fitCamera(): void {
    const box = new THREE.Box3().setFromObject(this.rootGroup);
    if (box.isEmpty()) return;
    const frameSize = box.getSize(new THREE.Vector3());
    const frameSpan = Math.max(frameSize.x, frameSize.y, frameSize.z, 100);

    // If a scale reference is visible and within 2.4x of the frame's height/span, frame both together
    if (this.scaleRefGroup.children.length > 0) {
      const refBox = new THREE.Box3().setFromObject(this.scaleRefGroup);
      if (!refBox.isEmpty()) {
        const refSize = refBox.getSize(new THREE.Vector3());
        const refSpan = Math.max(refSize.x, refSize.y, refSize.z);
        if (refSpan <= frameSpan * 2.4) {
          box.union(refBox);
        }
      }
    }

    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const radius = Math.max(size.length() * 0.5, 100);

    const fovRad = (this.camera.fov * Math.PI) / 180;
    const dist = (radius / Math.sin(fovRad * 0.5)) * 1.1;
    this.controls.target.copy(center);
    this.camera.position.set(
      center.x + dist * 0.62,
      center.y + dist * 0.42,
      center.z + dist * 0.72,
    );
    this.camera.near = Math.max(0.5, dist * 0.002);
    this.camera.far = dist * 20;
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  private applyHighlightColors(): void {
    if (!this.currentFrame) return;

    const stepMax = this.assemblyStepFilter;
    const activeConnsInStep = new Set<number>();
    let currentStepEdgeIdx: number | null = null;
    if (stepMax !== null) {
      for (const s of this.currentFrame.assembly_steps) {
        if (s.step <= stepMax) {
          const e = this.currentFrame.edges[s.edge_index];
          if (e) {
            activeConnsInStep.add(e.from_connector_idx);
            activeConnsInStep.add(e.to_connector_idx);
          }
          if (s.step === stepMax) {
            currentStepEdgeIdx = s.edge_index;
          }
        }
      }
    }

    const selectedEdge =
      this.selectedEdgeIdx !== null ? this.currentFrame.edges[this.selectedEdgeIdx] : null;
    const hasGroupHighlight = this.highlightedEdges !== null && this.highlightedEdges.size > 0;

    this.strutMeshes.forEach((mesh, idx) => {
      const edge = this.currentFrame!.edges[idx];
      const mat = mesh.material as THREE.MeshStandardMaterial;

      if (stepMax !== null) {
        const isCurrent = idx === currentStepEdgeIdx;
        const isBuilt = edge.assembly_step <= stepMax;
        if (isCurrent) {
          mat.color.setHex(COLOR_STRUT_SELECTED);
          mat.transparent = false;
          mat.opacity = 1.0;
          mat.depthWrite = true;
        } else if (isBuilt) {
          mat.color.setHex(edge.uses_closing_socket ? COLOR_STRUT_CLOSING : COLOR_STRUT_OK);
          mat.transparent = false;
          mat.opacity = 1.0;
          mat.depthWrite = true;
        } else {
          mat.color.setHex(0xb8b4ab);
          mat.transparent = true;
          mat.opacity = 0.14;
          mat.depthWrite = false;
        }
        return;
      }

      if (hasGroupHighlight) {
        if (this.highlightedEdges!.has(idx)) {
          mat.color.setHex(this.highlightedEdgeColor);
          mat.opacity = 1.0;
          mat.transparent = false;
          mat.depthWrite = true;
        } else {
          mat.color.setHex(0xc5c1b8);
          mat.opacity = 0.28;
          mat.transparent = true;
          mat.depthWrite = false;
        }
        return;
      }

      if (this.selectedEdgeIdx === idx) {
        mat.color.setHex(COLOR_STRUT_SELECTED);
      } else if (edge.status === 'error') {
        mat.color.setHex(COLOR_STRUT_ERR);
      } else if (edge.status === 'warn') {
        mat.color.setHex(COLOR_STRUT_WARN);
      } else if (edge.uses_closing_socket) {
        mat.color.setHex(COLOR_STRUT_CLOSING);
      } else {
        mat.color.setHex(COLOR_STRUT_OK);
      }
      mat.opacity = 1.0;
      mat.transparent = false;
      mat.depthWrite = true;
    });

    this.connectorGroups.forEach((grp, idx) => {
      const conn = this.currentFrame!.connectors[idx];
      const mat = grp.userData.material as THREE.MeshStandardMaterial;
      const hasMultiConnHighlight = this.highlightedConnectors !== null;
      const isSelected = hasMultiConnHighlight
        ? this.highlightedConnectors!.has(idx)
        : idx === this.selectedConnectorIdx ||
          (selectedEdge !== null &&
            (selectedEdge.from_connector_idx === idx || selectedEdge.to_connector_idx === idx));

      if (stepMax !== null && !activeConnsInStep.has(idx)) {
        mat.color.setHex(0xb8b4ab);
        mat.transparent = true;
        mat.opacity = 0.12;
        mat.depthWrite = false;
        if (this.labelSprites[idx]) this.labelSprites[idx].visible = false;
        return;
      }

      if (this.labelSprites[idx]) this.labelSprites[idx].visible = true;

      if (isSelected) {
        mat.color.setHex(COLOR_HUB_SELECTED);
      } else if (hasMultiConnHighlight) {
        mat.color.setHex(0xb5b9c0);
      } else if (conn.status === 'error') {
        mat.color.setHex(COLOR_HUB_ERR);
      } else if (conn.status === 'warn') {
        mat.color.setHex(COLOR_HUB_WARN);
      } else if (conn.bridge_nodes.length > 1) {
        mat.color.setHex(COLOR_HUB_BRIDGE);
      } else {
        mat.color.setHex(COLOR_HUB_OK);
      }

      const dimHub = hasMultiConnHighlight && !isSelected;
      mat.transparent = this.showXray || dimHub;
      mat.opacity = dimHub ? 0.35 : this.showXray ? 0.45 : 1.0;
      mat.depthWrite = !this.showXray && !dimHub;

      const sprite = this.labelSprites[idx];
      if (sprite) {
        sprite.visible = hasMultiConnHighlight ? isSelected : true;
        const wasActive = Boolean(sprite.userData.active);
        if (wasActive !== isSelected) {
          sprite.userData.active = isSelected;
          const oldMat = sprite.material as THREE.SpriteMaterial;
          oldMat.map?.dispose();
          oldMat.map = this.makeBadgeTexture((sprite.userData.id as string) || conn.id, isSelected);
          oldMat.needsUpdate = true;
        }
      }
    });
  }

  private createBadgeSprite(text: string, active: boolean): THREE.Sprite {
    const mat = new THREE.SpriteMaterial({
      map: this.makeBadgeTexture(text, active),
      transparent: true,
      depthTest: false,
    });
    const sprite = new THREE.Sprite(mat);
    sprite.renderOrder = 20;
    return sprite;
  }

  private makeBadgeTexture(text: string, active: boolean): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 86;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    ctx.fillStyle = active ? '#d4551f' : 'rgba(25, 27, 31, 0.86)';
    ctx.beginPath();
    ctx.roundRect(10, 10, 140, 66, 16);
    ctx.fill();

    ctx.strokeStyle = active ? '#ffffff' : 'rgba(255, 255, 255, 0.45)';
    ctx.lineWidth = 4;
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.font = '600 34px "IBM Plex Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 80, 44);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private clearSceneGroups(): void {
    this.disposeGroupChildren(this.rootGroup);
    this.disposeGroupChildren(this.ghostGroup);
    this.disposeGroupChildren(this.labelGroup);
    this.disposeGroupChildren(this.stabilityGroup);
    this.disposeGroupChildren(this.removedGroup);
    this.disposeGroupChildren(this.scaleRefGroup);

    if (this.gridHelper) {
      this.scene.remove(this.gridHelper);
      this.gridHelper.dispose();
      this.gridHelper = null;
    }

    this.strutMeshes = [];
    this.connectorGroups = [];
    this.labelSprites = [];
    this.pickables = [];
    this.removedPickables = [];
  }

  dispose(): void {
    cancelAnimationFrame(this.animId);
    this.resizeObserver.disconnect();
    this.renderer.domElement.removeEventListener('pointerdown', this.onPointerDown);
    this.renderer.domElement.removeEventListener('pointerup', this.onPointerUp);
    this.clearSceneGroups();
    this.renderer.dispose();
  }
}
