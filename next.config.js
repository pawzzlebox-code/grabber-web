const path = require('path')

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  outputFileTracingRoot: path.join(__dirname),
  poweredByHeader: false,
  productionBrowserSourceMaps: false,
  images: {
    unoptimized: true,
  },
  experimental: {
    // Disable client-side Bloom filters (__routerFilterStatic / __routerFilterDynamic)
    // in _buildManifest.js so hidden App Router paths (/admin, /api/admin/*, /api/internal/*)
    // cannot be enumerated offline against bitArray.
    clientRouterFilter: false,
  },
}

module.exports = nextConfig
