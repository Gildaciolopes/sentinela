'use client';

import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { ContactShadows, Environment, Lightformer, useGLTF } from '@react-three/drei';
import { useEffect, useMemo, useRef, type RefObject } from 'react';
import type { Group, Object3D } from 'three';

import { PARTS, partOffset, stepSpring, type SpringState } from '@/lib/exploded';

export const MODEL_URL = '/models/sentinela-device.v1.glb';

export interface SceneState {
  /** Explosion progress 0..1, written by the scroll handler, read every frame. */
  explosion: number;
}

interface Placed {
  objects: Object3D[];
  base: [number, number, number][];
  spec: (typeof PARTS)[number];
}

function Device({
  state,
  onFirstFrame,
}: {
  state: RefObject<SceneState>;
  onFirstFrame: () => void;
}) {
  // No Draco (CDN) and no Meshopt (WebAssembly, blocked by the CSP): the model is plain glTF.
  const { scene } = useGLTF(MODEL_URL, false, false);
  const root = useRef<Group>(null);
  const spring = useRef<SpringState>({ value: 0, velocity: 0 });
  const painted = useRef(false);

  const placed = useMemo<Placed[]>(
    () =>
      PARTS.map((spec) => {
        const objects = spec.nodes
          .map((name) => scene.getObjectByName(name))
          .filter((o): o is Object3D => Boolean(o));
        return {
          spec,
          objects,
          base: objects.map((o) => o.position.toArray() as [number, number, number]),
        };
      }),
    [scene],
  );

  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.05);
    spring.current = stepSpring(spring.current, state.current.explosion, dt);
    const e = spring.current.value;
    for (const { spec, objects, base } of placed) {
      const [dx, dy, dz] = partOffset(spec, e);
      objects.forEach((o, i) =>
        o.position.set(base[i]![0] + dx, base[i]![1] + dy, base[i]![2] + dz),
      );
    }
    // The whole object turns a little while it opens, so it never reads as a flat slide.
    if (root.current) root.current.rotation.y = -0.45 + 0.55 * e;
    if (!painted.current) {
      painted.current = true;
      onFirstFrame();
    }
  });

  return (
    <group ref={root} position={[0, -0.4, 0]}>
      <primitive object={scene} />
    </group>
  );
}

/**
 * Keeps the whole exploded device in frame: the narrower the stage, the further the camera sits
 * (a portrait stage on desktop, a short wide one on phones).
 */
function CameraRig() {
  const camera = useThree((s) => s.camera);
  const aspect = useThree((s) => s.size.width / Math.max(1, s.size.height));
  useEffect(() => {
    const k = aspect >= 1.2 ? 1.15 : 1.15 + (1.2 - aspect) * 0.8;
    camera.position.set(8.2 * k, 5.6 * k, 9.6 * k);
    camera.lookAt(0, 0.7, 0);
    camera.updateProjectionMatrix();
  }, [camera, aspect]);
  return null;
}

/** Soft studio light from lightformers built in code: no environment file, no network. */
function Studio() {
  return (
    <>
      <ambientLight intensity={0.45} />
      <directionalLight position={[4, 9, 6]} intensity={1.1} />
      <Environment resolution={256} frames={1}>
        <Lightformer
          form="rect"
          intensity={2.4}
          position={[0, 6, 4]}
          rotation-x={Math.PI / 2.4}
          scale={[12, 7, 1]}
        />
        <Lightformer
          form="rect"
          intensity={1.1}
          position={[-7, 2, 1]}
          rotation-y={Math.PI / 2}
          scale={[8, 5, 1]}
        />
        <Lightformer
          form="rect"
          intensity={0.9}
          position={[7, 1.5, -2]}
          rotation-y={-Math.PI / 2}
          scale={[8, 5, 1]}
        />
        <Lightformer form="rect" intensity={0.5} position={[0, 1, -8]} scale={[12, 4, 1]} />
      </Environment>
    </>
  );
}

export default function DeviceCanvas({
  state,
  running,
  onReady,
  onError,
}: {
  state: RefObject<SceneState>;
  /** False while the story is off screen: the render loop stops. */
  running: boolean;
  onReady: () => void;
  onError: () => void;
}) {
  useEffect(() => {
    useGLTF.preload(MODEL_URL, false, false);
  }, []);

  return (
    <Canvas
      data-testid="device-canvas"
      dpr={[1, 1.75]}
      camera={{ position: [8.2, 5.6, 9.6], fov: 26, near: 0.5, far: 60 }}
      gl={{ antialias: true, alpha: true, powerPreference: 'default' }}
      onCreated={({ gl, camera }) => {
        camera.lookAt(0, 0.7, 0);
        gl.domElement.addEventListener('webglcontextlost', (e) => {
          e.preventDefault();
          onError();
        });
      }}
      frameloop={running ? 'always' : 'never'}
      aria-hidden="true"
      style={{ position: 'absolute', inset: 0 }}
    >
      <Studio />
      <CameraRig />
      <Device state={state} onFirstFrame={onReady} />
      <ContactShadows
        position={[0, -0.45, 0]}
        opacity={0.32}
        scale={16}
        blur={2.8}
        far={5}
        resolution={256}
      />
    </Canvas>
  );
}
