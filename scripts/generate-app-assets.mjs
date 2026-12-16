#!/usr/bin/env node
/**
 * Генерация графических ресурсов приложения из public/favicon.svg.
 *
 * Обычный запуск (в CI перед `@capacitor/assets generate`):
 *   node scripts/generate-app-assets.mjs
 *   -> создаёт в assets/ Custom-режим для @capacitor/assets:
 *      icon-only.png, icon-foreground.png, icon-background.png (1024x1024), splash.png (2732x2732)
 *
 * Аварийный режим (если @capacitor/assets не сработал):
 *   node scripts/generate-app-assets.mjs --direct
 *   -> дополнительно пишет иконки/сплэш напрямую в android/app/src/main/res/
 *
 * Зависимость: @resvg/resvg-js (в CI ставится через `npm install --no-save`).
 * Опциональный флаг --root <путь> — корень проекта (по умолчанию — папка выше scripts/).
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

const argv = process.argv.slice(2);
const direct = argv.includes('--direct');
const rootIndex = argv.indexOf('--root');
const ROOT = rootIndex !== -1 ? resolve(argv[rootIndex + 1]) : resolve(dirname(fileURLToPath(import.meta.url)), '..');

const FAVICON = join(ROOT, 'public', 'favicon.svg');
const ASSETS_DIR = join(ROOT, 'assets');
const RES_DIR = join(ROOT, 'android', 'app', 'src', 'main', 'res');

const svgSource = readFileSync(FAVICON, 'utf8');

const BACKGROUND = '#000000';
const ICON_SIZE = 1024;
const SPLASH_SIZE = 2732;
// Слои для Custom-режима @capacitor/assets (icon-only/foreground/background):
// сам favicon имеет внутренние поля (~69% ширины viewBox занято фигурами).
// - icon-only: как есть — у фигур есть свои поля, ничего не обрежется.
// - foreground: @capacitor/assets вставляет inset 16.7% в adaptive-icon XML,
//   поэтому рисуем его крупнее (1.45), чтобы лого заполнило видимую зону (~66%).
// - сплэш: лого ~22% высоты холста по центру.
const LOGO_SCALE_ICON = 1.0;
const LOGO_SCALE_FOREGROUND = 1.45;
const LOGO_SCALE_SPLASH = 0.22;
// В аварийном режиме (--direct) XML без inset, Android сам маскирует центр (~66%),
// поэтому foreground рисуем уже вписанным в эту зону.
const LOGO_SCALE_FOREGROUND_DIRECT = 0.96;

if (!svgSource || !svgSource.includes('<svg')) {
  console.error('public/favicon.svg не найден или пуст');
  process.exit(1);
}

function readViewBox(source) {
  const m = source.match(/viewBox\s*=\s*["']\s*([-\d.,\s]+)["']/i);
  if (m) {
    const p = m[1].trim().split(/[\s,]+/).map(Number);
    if (p.length === 4 && p.every((n) => Number.isFinite(n)) && p[2] > 0 && p[3] > 0) {
      return { w: p[2], h: p[3] };
    }
  }
  const w = Number((source.match(/<svg[^>]*\swidth\s*=\s*["']\s*([\d.]+)/i) || [])[1] || 512);
  const h = Number((source.match(/<svg[^>]*\sheight\s*=\s*["']\s*([\d.]+)/i) || [])[1] || 512);
  return { w, h };
}

function renderPng(source, width) {
  const doc = new Resvg(source, { fitTo: { mode: 'width', value: width } }).render();
  return { png: Buffer.from(doc.asPng()), width: doc.width, height: doc.height };
}

// Кладёт PNG-лого по центру квадрата canvasSize (опционально фон и круглая маска)
function composeCanvas({ canvasSize, inner, bg, logoScale, circular }) {
  const innerMax = canvasSize * logoScale;
  const ratio = Math.min(innerMax / inner.width, innerMax / inner.height);
  const w = Math.round(inner.width * ratio);
  const h = Math.round(inner.height * ratio);
  const x = Math.round((canvasSize - w) / 2);
  const y = Math.round((canvasSize - h) / 2);
  const href = 'data:image/png;base64,' + inner.png.toString('base64');
  const rect = bg ? `<rect width="${canvasSize}" height="${canvasSize}" fill="${bg}"/>` : '';
  const clipId = 'clip-circle';
  const clip = circular
    ? `<defs><clipPath id="${clipId}"><circle cx="${canvasSize / 2}" cy="${canvasSize / 2}" r="${canvasSize / 2}"/></clipPath></defs><g clip-path="url(#${clipId})">`
    : '<g>';
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${canvasSize}" height="${canvasSize}" viewBox="0 0 ${canvasSize} ${canvasSize}">${clip}${rect}<image x="${x}" y="${y}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid meet" href="${href}" xlink:href="${href}"/></g></svg>`;
}

function writePng(path, source, width) {
  mkdirSync(dirname(path), { recursive: true });
  const { png } = renderPng(source, width);
  writeFileSync(path, png);
  console.log(`  OK ${path} (${(png.length / 1024).toFixed(1)} KB)`);
}

const { w: vbW, h: vbH } = readViewBox(svgSource);
console.log(`favicon.svg: viewBox ${vbW}x${vbH} -> генерируем ресурсы (root: ${ROOT})`);

// 1) Сырой рендер favicon (прозрачный фон), затем композиция слоёв
const raw = renderPng(svgSource, ICON_SIZE);

const iconOnlySvg = composeCanvas({ canvasSize: ICON_SIZE, inner: raw, bg: BACKGROUND, logoScale: LOGO_SCALE_ICON });
const foregroundSvg = composeCanvas({ canvasSize: ICON_SIZE, inner: raw, bg: null, logoScale: LOGO_SCALE_FOREGROUND });
const backgroundSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}" viewBox="0 0 ${ICON_SIZE} ${ICON_SIZE}"><rect width="${ICON_SIZE}" height="${ICON_SIZE}" fill="${BACKGROUND}"/></svg>`;
const splashInner = renderPng(svgSource, Math.round(SPLASH_SIZE * LOGO_SCALE_SPLASH));
const splashSvg = composeCanvas({ canvasSize: SPLASH_SIZE, inner: splashInner, bg: BACKGROUND, logoScale: 1 });

mkdirSync(ASSETS_DIR, { recursive: true });
writePng(join(ASSETS_DIR, 'icon-only.png'), iconOnlySvg, ICON_SIZE);
writePng(join(ASSETS_DIR, 'icon-foreground.png'), foregroundSvg, ICON_SIZE);
writePng(join(ASSETS_DIR, 'icon-background.png'), backgroundSvg, ICON_SIZE);
writePng(join(ASSETS_DIR, 'splash.png'), splashSvg, SPLASH_SIZE);

// 2) Аварийный режим: прямая запись в res/ (минуя @capacitor/assets)
if (direct) {
  console.log('Режим --direct: пишем иконки напрямую в android/app/src/main/res/');
  const densities = [
    ['mdpi', 48],
    ['hdpi', 72],
    ['xhdpi', 96],
    ['xxhdpi', 144],
    ['xxxhdpi', 192],
  ];
  for (const [density, size] of densities) {
    const dir = join(RES_DIR, `mipmap-${density}`);
    const launcherSvg = composeCanvas({ canvasSize: size, inner: raw, bg: BACKGROUND, logoScale: LOGO_SCALE_ICON });
    const roundSvg = composeCanvas({ canvasSize: size, inner: raw, bg: BACKGROUND, logoScale: LOGO_SCALE_ICON, circular: true });
    const fgSvg = composeCanvas({ canvasSize: size, inner: raw, bg: null, logoScale: LOGO_SCALE_FOREGROUND_DIRECT });
    writePng(join(dir, 'ic_launcher.png'), launcherSvg, size);
    writePng(join(dir, 'ic_launcher_round.png'), roundSvg, size);
    writePng(join(dir, 'ic_launcher_foreground.png'), fgSvg, size);
  }
  writePng(join(RES_DIR, 'drawable', 'splash.png'), splashSvg, SPLASH_SIZE);
}

console.log('Готово.');
