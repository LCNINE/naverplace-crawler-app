/** @type {import('tailwindcss').Config} */
export default {
  content: ["./src/renderer/**/*.{html,tsx,ts}"],
  theme: {
    extend: {
      colors: {
        ink: "#191f28",
        sub: "#5c6673",
        ground: "#f2f4f6",
        brand: "#1b6fe8",
        danger: "#c9343e",
      },
    },
  },
  plugins: [],
};
