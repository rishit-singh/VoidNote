/** Exact Paper-derived colors shared by Tailwind and generated brand assets. */
export const palette = {
  page: "#151a21",
  sidebar: "#11161c",
  surface: "#1b222c",
  hover: "#222a35",
  stroke: "#2b333e",
  "stroke-strong": "#3a4554",
  text: "#e2e8f0",
  secondary: "#c7d0dd",
  muted: "#99a5b5",
  red: "#d97575",
  error: "#f2a5a5",
  mint: "#b8d4c4",
  blue: "#a9bdd7",
  divider: "#252d37",
  active: "#cbd5e1",
  destructive: "#ad4e58",
} as const;

/** Shared geometry; browser layout and Tailwind use the same boundaries. */
export const layout = {
  mobileMax: 760,
  profileMin: 1101,
  askMin: 1200,
  rail: 224,
  note: 800,
  noteWide: 1104,
  profile: 762,
  profileDirectory: 278,
} as const;

/** shadcn surfaces resolve to the same palette as domain components. */
export const semanticPalette = {
  background: palette.page,
  foreground: palette.text,
  card: palette.surface,
  "card-foreground": palette.text,
  popover: palette.surface,
  "popover-foreground": palette.text,
  primary: palette.text,
  "primary-foreground": palette.page,
  secondary: palette.hover,
  "secondary-foreground": palette.text,
  muted: palette.hover,
  "muted-foreground": palette.muted,
  accent: palette.hover,
  "accent-foreground": palette.text,
  destructive: palette.destructive,
  "destructive-foreground": "#ffffff",
  border: palette.stroke,
  input: palette["stroke-strong"],
  ring: palette.secondary,
} as const;
