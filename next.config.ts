import type { NextConfig } from "next";

const isCfExport = process.env.NEXT_OUTPUT === "export";

const nextConfig: NextConfig = {
  ...(isCfExport ? { output: "export", trailingSlash: true } : {}),
  images: {
    unoptimized: true,
  },
  serverExternalPackages: ["bcryptjs", "@prisma/client", "prisma"],
};

export default nextConfig;
