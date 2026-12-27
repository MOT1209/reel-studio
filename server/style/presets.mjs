// Curated ready-made channel style presets (schema-valid for schemas/style-profile.schema.json).
// Users can browse them via GET /api/styles/presets and save one as a profile via POST /api/styles/presets/:id/apply.
import crypto from 'node:crypto';
import * as PR from './profile.mjs';

const presetIdHex = (slug) => crypto.createHash('sha256').update(`preset:${slug}`).digest('hex').slice(0, 12);

const RAW = [
  {
    slug: 'noir-science',
    name: 'علمي داكن (Noir Science)',
    description: 'خلفية داكنة تقنية مع تباين عالٍ، إيقاع متوسط سريع مثالي للشروحات العلمية والتاريخية.',
    theme: 'dark',
    roles: { bg: '#0C1014', card: '#141A21', elev: '#1C242E', text: '#F4F3EE', sec: '#9AA5AE', accent: '#36C98F', blue: '#4DA3FF', success: '#36C98F', warning: '#F28A30' },
    shotSec: 2.8,
    pace: 'fast',
    transitions: [{ type: 'push', share: 0.5 }, { type: 'fade', share: 0.35 }, { type: 'zoom', share: 0.15 }],
    captionStyle: { style: 'boxed', position: 'bottom', boxed: true, highlight: true, textColor: '#F4F3EE', highlightColor: '#36C98F' },
    titleAnim: 'rise',
    media: { fullscreen: 0.2, card: 0.65, text: 0.15 },
    density: { level: 'medium', score: 0.55 },
  },
  {
    slug: 'paper-editorial',
    name: 'تحريري ورقي (Paper Editorial)',
    description: 'طابع مجلة هادئ بألوان ورقية دافئة، مناسب للمقالات المرئية والمحتوى التحليلي العميق.',
    theme: 'light',
    roles: { bg: '#F4EFE6', card: '#EBE3D5', elev: '#E2D8C7', text: '#1C1917', sec: '#5C554C', accent: '#C2410C', blue: '#1D4ED8', success: '#15803D', warning: '#B45309' },
    shotSec: 4.0,
    pace: 'medium',
    transitions: [{ type: 'fade', share: 0.65 }, { type: 'slide', share: 0.25 }, { type: 'none', share: 0.1 }],
    captionStyle: { style: 'minimal', position: 'bottom', boxed: false, highlight: true, textColor: '#1C1917', highlightColor: '#C2410C' },
    titleAnim: 'fade',
    media: { fullscreen: 0.15, card: 0.6, text: 0.25 },
    density: { level: 'low', score: 0.35 },
  },
  {
    slug: 'viral-fast',
    name: 'ريلز سريعة (Viral Hook)',
    description: 'قطع سريع وإيقاع عالي الطاقة مع كابشن كاريوكي بارز لجذب الانتباه من أول ثانية.',
    theme: 'dark',
    roles: { bg: '#09090B', card: '#141418', elev: '#1E1E26', text: '#FFFFFF', sec: '#A1A1AA', accent: '#FACC15', blue: '#38BDF8', success: '#4ADE80', warning: '#FB7185' },
    shotSec: 1.8,
    pace: 'very-fast',
    transitions: [{ type: 'zoom', share: 0.45 }, { type: 'wipe', share: 0.3 }, { type: 'none', share: 0.25 }],
    captionStyle: { style: 'karaoke', position: 'center', boxed: false, highlight: true, textColor: '#FFFFFF', highlightColor: '#FACC15' },
    titleAnim: 'pop',
    media: { fullscreen: 0.45, card: 0.3, text: 0.25 },
    density: { level: 'high', score: 0.8 },
  },
  {
    slug: 'cinema-gold',
    name: 'سينمائي ذهبي (Cinema Gold)',
    description: 'مظهر وثائقي فخم بلمسات ذهبية دافئة وانتقالات ناعمة بطيئة.',
    theme: 'dark',
    roles: { bg: '#100E0C', card: '#1A1612', elev: '#241E18', text: '#F7F1E3', sec: '#B5A894', accent: '#EAB308', blue: '#60A5FA', success: '#34D399', warning: '#F97316' },
    shotSec: 4.2,
    pace: 'slow',
    transitions: [{ type: 'fade', share: 0.8 }, { type: 'zoom', share: 0.2 }],
    captionStyle: { style: 'outline', position: 'bottom', outline: true, highlight: true, textColor: '#F7F1E3', highlightColor: '#EAB308' },
    titleAnim: 'words',
    media: { fullscreen: 0.55, card: 0.3, text: 0.15 },
    density: { level: 'low', score: 0.4 },
  },
  {
    slug: 'cyber-dev',
    name: 'برمجي / تقني (Tech & Code)',
    description: 'لوحة ألوان مستوحاة من بيئات البرمجة الحديثة، مثالية لشروحات الذكاء الاصطناعي والبرمجة.',
    theme: 'dark',
    roles: { bg: '#0B1220', card: '#111B2E', elev: '#19263F', text: '#E2E8F0', sec: '#94A3B8', accent: '#38BDF8', blue: '#818CF8', success: '#2DD4BF', warning: '#FBBF24' },
    shotSec: 2.6,
    pace: 'fast',
    transitions: [{ type: 'slide', share: 0.5 }, { type: 'push', share: 0.35 }, { type: 'none', share: 0.15 }],
    captionStyle: { style: 'boxed', position: 'bottom', boxed: true, highlight: true, textColor: '#E2E8F0', highlightColor: '#38BDF8' },
    titleAnim: 'rise',
    media: { fullscreen: 0.15, card: 0.7, text: 0.15 },
    density: { level: 'medium', score: 0.6 },
  },
];

function buildProfile(p) {
  const now = new Date().toISOString();
  return {
    id: presetIdHex(p.slug),
    name: p.name,
    description: p.description,
    version: 1,
    status: 'ready',
    references: [],
    visual: {
      colorPalette: [
        { hex: p.roles.bg, share: 0.45 },
        { hex: p.roles.card, share: 0.25 },
        { hex: p.roles.accent, share: 0.15 },
        { hex: p.roles.blue, share: 0.1 },
        { hex: p.roles.text, share: 0.05 },
      ],
      roles: { ...p.roles },
      theme: p.theme,
      background: { hex: p.roles.bg, type: 'solid' },
      composition: { subjectPlacement: 'center', textPlacement: p.captionStyle.position, imageTextBalance: 0.5, contrast: null, brightness: null, saturation: null },
      mediaPreference: { ...p.media },
      visualDensity: { level: p.density.level, score: p.density.score, elements: null },
    },
    editing: {
      averageShotDuration: p.shotSec,
      medianShotDuration: p.shotSec,
      cutsPerMinute: Math.round((60 / p.shotSec) * 10) / 10,
      editingPace: p.pace,
      transitionPreferences: p.transitions.map((t) => ({ ...t })),
      transitionDuration: 0.35,
    },
    typography: {
      fontFamily: null,
      titleFont: null,
      fontWeight: 700,
      titleStyle: { size: null, weight: 800, color: p.roles.text, position: 'top', boxed: false, boxColor: null, animation: p.titleAnim },
      captionStyle: { ...p.captionStyle },
    },
    audio: null,
    confidence: { editing: 1, transitions: 1, camera: null, visual: 1, typography: 1, captions: 1, audio: null },
    manual: [],
    createdAt: now,
    updatedAt: now,
  };
}

/** Returns public list of curated style presets. */
export function listPresets() {
  return RAW.map((p) => ({
    id: p.slug,
    name: p.name,
    description: p.description,
    theme: p.theme,
    roles: { ...p.roles },
    pace: p.pace,
    shotSec: p.shotSec,
    captionStyle: p.captionStyle.style,
  }));
}

/** Returns a schema-valid profile object for a preset slug, or null. */
export function getPresetProfile(slug) {
  const p = RAW.find((x) => x.slug === slug);
  return p ? buildProfile(p) : null;
}

/** Imports a preset as a new saved style profile in data/styles/profiles. */
export function applyPreset(slug, { name } = {}) {
  const profile = getPresetProfile(slug);
  if (!profile) throw Object.assign(new Error(`unknown style preset: ${slug}`), { status: 404 });
  if (typeof name === 'string' && name.trim()) profile.name = name.trim().slice(0, 80);
  return PR.importProfile({ kind: PR.EXPORT_KIND, profile });
}
