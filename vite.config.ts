import { defineConfig } from 'vite';

export default defineConfig({
  root: './src',
  envDir: '..', // .env is next to package.json
  build: {
    outDir: '../dist',
    minify: false,
    emptyOutDir: true,
  },
});
