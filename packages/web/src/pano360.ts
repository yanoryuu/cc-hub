// 360 度の映像(equirectangular 2:1)を見回す表示。球の内側に映像を貼り、ドラッグで向きを変える。
// three.js は重いので、使うときだけ読み込む(import('../pano360'))
import * as THREE from 'three';

export interface PanoHandle {
  /** 正面に戻す */
  reset(): void;
  dispose(): void;
}

const FOV = 75;

export function createPano(container: HTMLElement, media: HTMLVideoElement | HTMLImageElement): PanoHandle {
  const renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  const canvas = renderer.domElement;
  canvas.className = 'p360-canvas';
  canvas.tabIndex = -1;
  container.appendChild(canvas);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(FOV, 1, 0.1, 100);
  const geo = new THREE.SphereGeometry(10, 96, 48);
  geo.scale(-1, 1, 1); // 内側から見る
  const tex = media instanceof HTMLVideoElement ? new THREE.VideoTexture(media) : new THREE.Texture(media);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  if (!(media instanceof HTMLVideoElement)) tex.needsUpdate = true;
  // 動画の VideoTexture は再生中の新しいフレームでしか更新されない。止めたままでも最初の画とシーク先の画を出す
  const refresh = () => {
    tex.needsUpdate = true;
  };
  if (media instanceof HTMLVideoElement) {
    media.addEventListener('seeked', refresh);
    if (media.readyState >= 2) refresh();
  }
  const mat = new THREE.MeshBasicMaterial({ map: tex });
  scene.add(new THREE.Mesh(geo, mat));

  // 向き(度)。lon = 左右、lat = 上下。映像の中央(u = 0.5)は -x の向きにあるので、lon = 180 が正面
  const FRONT = 180;
  let lon = FRONT;
  let lat = 0;
  const target = new THREE.Vector3();
  const look = () => {
    lat = Math.max(-85, Math.min(85, lat));
    const phi = THREE.MathUtils.degToRad(90 - lat);
    const theta = THREE.MathUtils.degToRad(lon);
    target.set(Math.sin(phi) * Math.cos(theta), Math.cos(phi), Math.sin(phi) * Math.sin(theta));
    camera.lookAt(target);
  };

  // ドラッグで見回す(マウス・タッチ共通)。つかんだ点が指についてくる速さにする
  let drag: { id: number; x: number; y: number; lon: number; lat: number } | null = null;
  const onDown = (e: PointerEvent) => {
    if (drag) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, lon, lat };
    canvas.setPointerCapture(e.pointerId);
    canvas.classList.add('dragging');
  };
  const onMove = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    const k = FOV / Math.max(1, container.clientHeight);
    lon = drag.lon - (e.clientX - drag.x) * k;
    lat = drag.lat + (e.clientY - drag.y) * k;
  };
  const onUp = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    canvas.classList.remove('dragging');
  };
  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointercancel', onUp);

  const resize = () => {
    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(container);
  resize();

  let raf = 0;
  const frame = () => {
    raf = requestAnimationFrame(frame);
    look();
    renderer.render(scene, camera);
  };
  frame();

  return {
    reset() {
      lon = FRONT;
      lat = 0;
    },
    dispose() {
      cancelAnimationFrame(raf);
      ro.disconnect();
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('pointercancel', onUp);
      if (media instanceof HTMLVideoElement) media.removeEventListener('seeked', refresh);
      tex.dispose();
      mat.dispose();
      geo.dispose();
      renderer.dispose();
      canvas.remove();
    },
  };
}
