#!/usr/bin/env node
/**
 * Generates apps/web/public/models/sentinela-device.v1.glb: a CONCEPT model of the Sentinela device
 * (the hardware is not built yet) made of simple, named meshes with PBR materials. The landing
 * page moves the named nodes along their axes for the scroll-driven exploded view; the node
 * names and axes are mirrored in apps/web/src/lib/exploded.ts (keep them in sync).
 *
 * Usage:  node tools/build-device-glb.mjs
 * three.js comes from apps/web (no extra dependency at the repo root). Output is committed.
 *
 * Model space: 1 unit ~ 3 cm, +y up, the device lies flat, +z faces the camera.
 * Palette follows docs/brand.md: frost white, graphite, brushed metal, one ice-cyan LED.
 */
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const webRequire = createRequire(path.join(root, 'apps/web/package.json'));
const load = (spec) => import(pathToFileURL(webRequire.resolve(spec)).href);

const THREE = await load('three');
const { GLTFExporter } = await load('three/addons/exporters/GLTFExporter.js');

// GLTFExporter reads blobs through FileReader, which Node does not have.
globalThis.FileReader = class {
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then((buffer) => {
      this.result = buffer;
      this.onloadend?.();
    });
  }
  readAsDataURL(blob) {
    blob.arrayBuffer().then((buffer) => {
      this.result = `data:${blob.type || 'application/octet-stream'};base64,${Buffer.from(buffer).toString('base64')}`;
      this.onloadend?.();
    });
  }
};

const mat = (name, color, roughness, metalness = 0) =>
  Object.assign(new THREE.MeshStandardMaterial({ color, roughness, metalness }), { name });

const M = {
  frost: mat('frost-white', 0xe8edf1, 0.62),
  graphite: mat('graphite', 0x30363d, 0.55),
  pcb: mat('pcb-graphite', 0x1f242a, 0.5),
  chip: mat('chip-black', 0x0f1214, 0.4),
  shield: mat('brushed-metal', 0xb9c0c8, 0.42, 0.9),
  steel: mat('stainless', 0xc9ced4, 0.32, 1),
  cable: mat('cable-graphite', 0x23282e, 0.7),
  led: mat('led-ice', 0x7fd8ea, 0.35),
  mesh: mat('mic-mesh', 0x15191d, 0.9),
};

function mesh(geometry, material, name, position = [0, 0, 0], rotation = [0, 0, 0]) {
  const m = new THREE.Mesh(geometry, material);
  m.name = name;
  m.position.set(...position);
  m.rotation.set(...rotation);
  return m;
}

function box(w, h, d, material, name, position, rotation) {
  return mesh(new THREE.BoxGeometry(w, h, d), material, name, position, rotation);
}

function cylinder(r, h, material, name, position, rotation, segments = 16) {
  return mesh(new THREE.CylinderGeometry(r, r, h, segments), material, name, position, rotation);
}

function roundedRect(width, depth, radius, path = new THREE.Shape()) {
  const x = -width / 2;
  const y = -depth / 2;
  path.moveTo(x + radius, y);
  path.lineTo(x + width - radius, y);
  path.quadraticCurveTo(x + width, y, x + width, y + radius);
  path.lineTo(x + width, y + depth - radius);
  path.quadraticCurveTo(x + width, y + depth, x + width - radius, y + depth);
  path.lineTo(x + radius, y + depth);
  path.quadraticCurveTo(x, y + depth, x, y + depth - radius);
  path.lineTo(x, y + radius);
  path.quadraticCurveTo(x, y, x + radius, y);
  return path;
}

/** Rounded slab lying flat: base at y = 0, `height` tall, optional rectangular opening. */
function slab(width, depth, height, radius, material, name, hole) {
  const shape = roundedRect(width, depth, radius);
  if (hole) shape.holes.push(roundedRect(hole.width, hole.depth, hole.radius, new THREE.Path()));
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: height,
    bevelEnabled: true,
    bevelThickness: 0.025,
    bevelSize: 0.025,
    bevelSegments: 1,
    curveSegments: 4,
  });
  geometry.rotateX(-Math.PI / 2);
  return mesh(geometry, material, name);
}

const W = 3.0;
const D = 2.0;
const WALL_H = 0.6;

// Enclosure bottom: graphite tray with two cable glands on the left wall.
const enclosureBottom = new THREE.Group();
enclosureBottom.name = 'enclosure_bottom';
enclosureBottom.add(slab(W, D, 0.1, 0.22, M.graphite, 'tray_floor'));
enclosureBottom.add(
  slab(W, D, WALL_H, 0.22, M.graphite, 'tray_wall', {
    width: W - 0.24,
    depth: D - 0.24,
    radius: 0.14,
  }),
);
for (const z of [-0.42, 0.42]) {
  enclosureBottom.add(
    cylinder(0.13, 0.3, M.frost, 'gland_nut', [-W / 2 - 0.05, 0.3, z], [0, 0, Math.PI / 2]),
  );
}
// Four standoffs the board rests on.
for (const x of [-1.15, 1.15]) {
  for (const z of [-0.6, 0.6]) {
    enclosureBottom.add(cylinder(0.07, 0.16, M.shield, 'standoff', [x, 0.18, z]));
  }
}

// Enclosure top: frost-white lid with screws and a small status LED lens.
const enclosureTop = new THREE.Group();
enclosureTop.name = 'enclosure_top';
enclosureTop.position.set(0, WALL_H, 0);
enclosureTop.add(slab(W, D, 0.2, 0.22, M.frost, 'lid'));
for (const x of [-1.2, 1.2]) {
  for (const z of [-0.72, 0.72]) {
    enclosureTop.add(cylinder(0.065, 0.04, M.graphite, 'screw', [x, 0.225, z]));
  }
}
enclosureTop.add(cylinder(0.09, 0.03, M.led, 'led_lens', [1.05, 0.225, 0.62]));
enclosureTop.add(box(0.8, 0.012, 0.012, M.graphite, 'lid_mark', [-0.9, 0.222, 0.65]));

// Board: graphite PCB with the ESP32-S3 module, chips, header, capacitors and the probe terminal.
const pcb = new THREE.Group();
pcb.name = 'pcb';
pcb.position.set(0, 0.28, 0);
pcb.add(mesh(new THREE.BoxGeometry(2.6, 0.05, 1.5), M.pcb, 'board'));
pcb.add(box(0.95, 0.1, 0.72, M.shield, 'esp32_module', [-0.55, 0.075, -0.28]));
pcb.add(box(0.95, 0.012, 0.22, M.chip, 'antenna_keepout', [-0.55, 0.031, 0.18]));
pcb.add(box(0.36, 0.06, 0.36, M.chip, 'chip_a', [0.55, 0.055, -0.38]));
pcb.add(box(0.26, 0.05, 0.26, M.chip, 'chip_b', [0.95, 0.05, 0.12]));
pcb.add(box(0.22, 0.04, 0.22, M.chip, 'chip_c', [0.45, 0.045, 0.2]));
pcb.add(box(1.1, 0.09, 0.1, M.chip, 'pin_header', [0.2, 0.07, 0.62]));
for (const [x, z] of [
  [0.15, -0.6],
  [0.4, -0.62],
  [0.88, -0.55],
]) {
  pcb.add(cylinder(0.065, 0.12, M.shield, 'capacitor', [x, 0.085, z]));
}
pcb.add(box(0.28, 0.2, 0.62, M.frost, 'probe_terminal', [-1.18, 0.125, 0.2]));
pcb.add(cylinder(0.04, 0.03, M.led, 'board_led', [1.15, 0.04, 0.55]));

// Probes: two stainless tips on graphite cables leaving through the glands.
function probe(name, z) {
  const group = new THREE.Group();
  group.name = name;
  const side = Math.sign(z);
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-W / 2 - 0.1, 0.3, z),
    new THREE.Vector3(-W / 2 - 0.55, 0.28, z + side * 0.25),
    new THREE.Vector3(-W / 2 - 0.95, 0.2, z + side * 0.6),
    new THREE.Vector3(-W / 2 - 1.2, 0.14, z + side * 0.95),
  ]);
  group.add(mesh(new THREE.TubeGeometry(curve, 24, 0.04, 6, false), M.cable, 'cable'));
  const end = curve.getPoint(1);
  const tangent = curve.getTangent(1);
  const tip = cylinder(0.065, 0.62, M.steel, 'tip', [0, 0, 0]);
  tip.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), tangent);
  tip.position.copy(end).addScaledVector(tangent, 0.28);
  group.add(tip);
  return group;
}
const probeA = probe('probe_cable_a', -0.42);
const probeB = probe('probe_cable_b', 0.42);

// Accelerometer board: small module clipped to the front wall (it rides on the compressor).
const accelerometer = new THREE.Group();
accelerometer.name = 'accelerometer_board';
accelerometer.position.set(0.7, 0.3, D / 2 + 0.28);
accelerometer.add(box(0.8, 0.05, 0.5, M.pcb, 'board'));
accelerometer.add(box(0.3, 0.07, 0.3, M.chip, 'mems', [0.1, 0.06, 0]));
accelerometer.add(box(0.14, 0.12, 0.3, M.frost, 'connector', [-0.28, 0.08, 0]));
accelerometer.add(box(0.6, 0.18, 0.05, M.frost, 'clip', [0, 0.05, -0.27]));

// Microphone: metal capsule with a porous front, behind the box.
const microphone = new THREE.Group();
microphone.name = 'microphone_capsule';
microphone.position.set(-0.8, 0.3, -D / 2 - 0.35);
microphone.add(cylinder(0.24, 0.5, M.shield, 'capsule', [0, 0, 0], [Math.PI / 2, 0, 0], 32));
microphone.add(cylinder(0.19, 0.03, M.mesh, 'mesh', [0, 0, -0.265], [Math.PI / 2, 0, 0], 32));
microphone.add(box(0.7, 0.12, 0.12, M.frost, 'bracket', [0, -0.18, 0.3]));

// Door sensor magnet: the half that sits on the door, clipped to the right wall for the render.
const door = new THREE.Group();
door.name = 'door_sensor_magnet';
door.position.set(W / 2 + 0.3, 0.3, 0.2);
door.add(box(0.36, 0.34, 0.7, M.frost, 'magnet_case'));
door.add(box(0.37, 0.05, 0.4, M.graphite, 'magnet_stripe', [0, 0.1, 0]));

const scene = new THREE.Scene();
scene.name = 'sentinela-device';
scene.add(enclosureBottom, enclosureTop, pcb, probeA, probeB, accelerometer, microphone, door);

const exporter = new GLTFExporter();
const glb = await exporter.parseAsync(scene, { binary: true });

const out = path.join(root, 'apps/web/public/models/sentinela-device.v1.glb');
mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, Buffer.from(glb));
console.log(`wrote ${path.relative(root, out)} (${(statSync(out).size / 1024).toFixed(1)} KB)`);
