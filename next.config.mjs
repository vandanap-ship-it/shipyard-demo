/** @type {import('next').NextConfig} */
const nextConfig = {
  eslint: {
    ignoreDuringBuilds: true,
  },
  // The React /dashboard, /my-tasks, /projects pages were removed when we
  // pivoted to serving the prototype at /workspace. Redirect any bookmarks
  // or stale links so users always land on the canonical UI.
  async redirects() {
    return [
      { source: '/dashboard',     destination: '/workspace', permanent: false },
      { source: '/my-tasks',      destination: '/workspace', permanent: false },
      { source: '/projects',      destination: '/workspace', permanent: false },
      { source: '/workspace.html',destination: '/workspace', permanent: false },
    ];
  },
  // Serve the static prototype HTML at the clean URL /workspace.
  async rewrites() {
    return [
      { source: '/workspace', destination: '/workspace.html' },
    ];
  },
};

export default nextConfig;
