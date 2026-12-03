import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  allowedDevOrigins: ["192.168.31.3", "192.168.0.107"],
  serverExternalPackages: ["undici"],
};

export default nextConfig;

