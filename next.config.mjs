import path from 'node:path';

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Bosun renders no next/image: the optimizer would only add an attack surface (and sharp) for nothing.
  // With this set Next answers /_next/image as a 404 and never loads the image optimizer.
  images: { unoptimized: true },
  webpack: (config, { isServer }) => {
    if (isServer) {
      config.externals = [...(config.externals || []), 'ssh2'];
    }
    if (!isServer) {
      // The browser never loads OS packages (they come from disk): give it a stub registry so the shared widget-spec
      // code does not drag loader.js (fs) and the adapters into the client bundle.
      config.resolve.alias = {
        ...config.resolve.alias,
        [path.resolve('src/lib/os/registry.js')]: path.resolve('src/lib/os/registry.browser.js'),
      };
    }
    return config;
  },
};

export default nextConfig;
