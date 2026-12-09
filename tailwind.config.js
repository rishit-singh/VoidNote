import animate from "tailwindcss-animate";
import plugin from "tailwindcss/plugin";
import { layout, palette, semanticPalette } from "./src/design/tokens.ts";

const rgbChannels = (hex) =>
  [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16)).join(" ");

/** @type {import('tailwindcss').Config} */
const config = {
  darkMode: "class",
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],

  theme: {
    extend: {
      screens: {
        desktop: `${layout.mobileMax + 1}px`,
        profile: `${layout.profileMin}px`,
        ask: `${layout.askMin}px`,
      },
      maxWidth: {
        note: `${layout.note}px`,
        "note-wide": `${layout.noteWide}px`,
        profile: `${layout.profile}px`,
      },
      width: {
        rail: `${layout.rail}px`,
        "profile-directory": `${layout.profileDirectory}px`,
      },
      fontSize: {
        control: ["13px", { lineHeight: "16px", fontWeight: "400" }],
        title: ["28px", { lineHeight: "36px", fontWeight: "500", letterSpacing: "-0.03em" }],
        section: ["18px", { lineHeight: "26px", fontWeight: "600" }],
        body: ["14px", { lineHeight: "24px" }],
        label: ["13px", { lineHeight: "20px", fontWeight: "500" }],
        meta: ["12px", { lineHeight: "18px" }],
      },
      spacing: { section: "2rem" },
      fontFamily: {
        mono: ["var(--font-ibm-plex-mono)", "ui-monospace", "monospace"],
        "mono-italic": ["var(--font-ibm-plex-mono-italic)", "ui-monospace", "monospace"],
      },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      colors: {
        vn: palette,
        background: "rgb(var(--background) / <alpha-value>)",
        foreground: "rgb(var(--foreground) / <alpha-value>)",
        card: {
          DEFAULT: "rgb(var(--card) / <alpha-value>)",
          foreground: "rgb(var(--card-foreground) / <alpha-value>)",
        },
        popover: {
          DEFAULT: "rgb(var(--popover) / <alpha-value>)",
          foreground: "rgb(var(--popover-foreground) / <alpha-value>)",
        },
        primary: {
          DEFAULT: "rgb(var(--primary) / <alpha-value>)",
          foreground: "rgb(var(--primary-foreground) / <alpha-value>)",
        },
        secondary: {
          DEFAULT: "rgb(var(--secondary) / <alpha-value>)",
          foreground: "rgb(var(--secondary-foreground) / <alpha-value>)",
        },
        muted: {
          DEFAULT: "rgb(var(--muted) / <alpha-value>)",
          foreground: "rgb(var(--muted-foreground) / <alpha-value>)",
        },
        accent: {
          DEFAULT: "rgb(var(--accent) / <alpha-value>)",
          foreground: "rgb(var(--accent-foreground) / <alpha-value>)",
        },
        destructive: {
          DEFAULT: "rgb(var(--destructive) / <alpha-value>)",
          foreground: "rgb(var(--destructive-foreground) / <alpha-value>)",
        },
        border: "rgb(var(--border) / <alpha-value>)",
        input: "rgb(var(--input) / <alpha-value>)",
        ring: "rgb(var(--ring) / <alpha-value>)",
        chart: {
          1: "hsl(var(--chart-1))",
          2: "hsl(var(--chart-2))",
          3: "hsl(var(--chart-3))",
          4: "hsl(var(--chart-4))",
          5: "hsl(var(--chart-5))",
        },
      },
    },
  },
  plugins: [
    animate,
    plugin(({ addBase, addVariant }) => {
      // A max-width screen object disables Tailwind 3's arbitrary min-* variants.
      addVariant("mobile", `@media (max-width: ${layout.mobileMax}px)`);
      addBase({
        ":root": {
          ...Object.fromEntries(
            Object.entries(semanticPalette).map(([name, hex]) => [`--${name}`, rgbChannels(hex)]),
          ),
          "--profile-directory-width": `${layout.profileDirectory}px`,
          "--note-width": `${layout.note}px`,
          "--note-wide-width": `${layout.noteWide}px`,
        },
      });
    }),
  ],
};

export default config;
