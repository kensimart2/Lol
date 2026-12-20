import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactCompiler: true,
  cacheComponents:false,
  async rewrites() {
    return {
      beforeFiles: [
        { source: "/:p((?!_next|favicon\\.ico|__nextjs).*)", destination: "http://127.0.0.1:3000/:p*" },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
  images: {
    unoptimized: process.env.NODE_ENV === 'development',
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '**',
      },
      {
        protocol: 'http',
        hostname: '**',
      },
    ],
  },
  // removing this will lead to preview issues within ideavo iframe.
  allowedDevOrigins: ['**.app', '**.dev', '**.ai'],
  typescript: {
    ignoreBuildErrors: true,
  },
  eslint: {
    ignoreDuringBuilds: true,
  },
  turbopack: {
    rules: {
      "*.{jsx,tsx}": {
        condition: { not: 'foreign' },
        loaders: [require.resolve('@ideavo/webpack-tagger')],
      },
    },
  },
} as NextConfig;

export default nextConfig;
