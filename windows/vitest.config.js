import { defineConfig } from 'vitest/config'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Windows-safe glob pattern for shared directory (forward slashes required)
const sharedGlob = path.resolve(__dirname, '..', 'shared').replace(/\\/g, '/') + '/**/*.js'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    environmentMatchGlobs: [
      ['**/renderer/**/*.test.js', 'jsdom'],
      ['**/*.dom.test.js', 'jsdom']
    ],
    include: [
      '../shared/**/__tests__/**/*.test.js',
      '../shared/**/*.test.js',
      'src/**/__tests__/**/*.test.js',
      'src/**/*.test.js',
      'service/**/__tests__/**/*.test.js',
      'service/**/*.test.js'
    ],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**'
    ],
    coverage: {
      provider: 'v8',
      all: true,
      reporter: ['text', 'html', 'lcov'],
      include: [
        sharedGlob,
        'src/main/**/*.js',
        'src/renderer/**/*.js'
      ],
      exclude: [
        '**/*.test.js',
        '**/__tests__/**',
        '**/node_modules/**',
        '**/dist/**',
        '**/build/**'
      ]
    },
    testTimeout: 10000,
    pool: 'threads',
    poolOptions: {
      threads: {
        singleThread: true
      }
    }
  },
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, '../shared')
    }
  }
})