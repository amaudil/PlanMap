export interface AllyVenue {
  id: string;
  name: string;
  category: string;
  emoji: string;
  rewardBadge: string;
  rewardShort: string;
  requiredCount: number;
  promoCode: string;
  defaultVibe: string;
  offsetLat: number;
  offsetLng: number;
}

export const ALLY_VENUES: AllyVenue[] = [
  {
    id: 'brew-house',
    name: 'Brew House',
    category: 'Cervecería & Kitchen',
    emoji: '🍺',
    rewardBadge: '4 personas = 1 Entrada Gratis',
    rewardShort: '1 Entrada Gratis en mesa',
    requiredCount: 4,
    promoCode: 'PA-2026',
    defaultVibe: '🎉 Rumba',
    offsetLat: 0.0021,
    offsetLng: 0.0017,
  },
  {
    id: 'tacos-birrias',
    name: 'Tacos & Birrias',
    category: 'Taquería & Cantina',
    emoji: '🌮',
    rewardBadge: '4 personas = Orden de Nachos Gratis',
    rewardShort: 'Orden de Nachos Gratis',
    requiredCount: 4,
    promoCode: 'TB-2026',
    defaultVibe: '🍔 Comida',
    offsetLat: -0.0039,
    offsetLng: 0.0028,
  },
  {
    id: 'cafe-central',
    name: 'Café Central',
    category: 'Specialty Coffee & Brunch',
    emoji: '☕',
    rewardBadge: '4 personas = 2x1 en Cold Brew',
    rewardShort: '2x1 en Cold Brew',
    requiredCount: 4,
    promoCode: 'CC-2026',
    defaultVibe: '☕ Chill',
    offsetLat: 0.0058,
    offsetLng: -0.0042,
  },
];

export function getAllyVenueById(id: string | null | undefined): AllyVenue | null {
  if (!id) return null;
  return ALLY_VENUES.find((v) => v.id === id) || null;
}

export function getAllyVenueCoords(
  venue: AllyVenue,
  anchorCoords: [number, number]
): [number, number] {
  return [
    Number((anchorCoords[0] + venue.offsetLat).toFixed(5)),
    Number((anchorCoords[1] + venue.offsetLng).toFixed(5)),
  ];
}

export const SIMULATED_ALLY_FRIENDS = [
  { name: 'Sofía', avatar: '😎', dLat: 0.00014, dLng: -0.00011 },
  { name: 'Mateo', avatar: '🚀', dLat: -0.00012, dLng: 0.00015 },
  { name: 'Vale', avatar: '🔥', dLat: 0.0001, dLng: 0.00016 },
  { name: 'Diego', avatar: '⚡', dLat: -0.00015, dLng: -0.00013 },
];
