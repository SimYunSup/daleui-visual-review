import { defineConfig } from "@pandacss/dev";
import daleuiPreset from "daleui/preset";

export default defineConfig({
  presets: ["@pandacss/preset-base", daleuiPreset],
  // daleui/styles.css already ships the reset.
  preflight: false,
  include: ["./src/**/*.{ts,tsx}"],
  outdir: "styled-system",
});
