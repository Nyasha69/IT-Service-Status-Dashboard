import { defineConfig } from 'vite';
import { resolve } from 'path';
import { fileURLToPath, URL } from 'node:url';
import { statusProxyPlugin } from './scripts/status-proxy.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  plugins: [statusProxyPlugin()],
  root: 'src-modern',
  publicDir: '../public-assets',
  base: './',

  build: {
    outDir: '../dist-modern',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2020',
    cssCodeSplit: true,
    cssMinify: 'lightningcss',
    minify: true,
    reportCompressedSize: false,
    chunkSizeWarningLimit: 600,

    rollupOptions: {
      input: {
        // Core monitoring pages
        main: resolve(__dirname, 'src-modern/index.html'),
        sites: resolve(__dirname, 'src-modern/sites.html'),
        settings: resolve(__dirname, 'src-modern/settings.html'),

        // Error / utility pages (kept lightweight)
        404: resolve(__dirname, 'src-modern/404.html'),
        500: resolve(__dirname, 'src-modern/500.html'),
        maintenance: resolve(__dirname, 'src-modern/maintenance.html'),
      },

      output: {
        // Manual chunk splitting for better caching
        manualChunks(id) {
          if (
            id.includes('node_modules/bootstrap/') ||
            id.includes('node_modules/@popperjs/core/')
          ) {
            return 'vendor-bootstrap';
          }
          if (id.includes('node_modules/apexcharts/')) {
            return 'vendor-charts';
          }
          if (id.includes('node_modules/alpinejs/') || id.includes('node_modules/sweetalert2/')) {
            return 'vendor-ui';
          }
        },
        // Asset naming for better caching
        chunkFileNames: 'assets/[name]-[hash].js',
        entryFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash].[ext]',
      },
    },
  },

  server: {
    port: 3000,
    host: '127.0.0.1',
    open: false,
    // Enable CORS for development
    cors: false,
  },

  preview: {
    port: 4173,
    host: '127.0.0.1',
    open: false,
  },

  css: {
    // Enable CSS source maps in development
    devSourcemap: true,
    preprocessorOptions: {
      scss: {
        api: 'modern-compiler',
        silenceDeprecations: [
          'legacy-js-api',
          'import',
          'global-builtin',
          'color-functions',
          'if-function',
        ],
      },
    },
  },

  resolve: {
    alias: {
      '@': resolve(__dirname, 'src-modern'),
      '~bootstrap': resolve(__dirname, 'node_modules/bootstrap'),
      '~bootstrap-icons': resolve(__dirname, 'node_modules/bootstrap-icons'),
    },
  },

  // Optimize dependencies
  optimizeDeps: {
    include: ['bootstrap', 'alpinejs', 'apexcharts', 'sweetalert2'],
  },

  esbuild: {
    // Strip console.* and debugger statements from production bundles
    drop: process.env.NODE_ENV === 'production' ? ['console', 'debugger'] : [],
  },
});
