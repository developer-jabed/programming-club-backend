import "dotenv/config";
import { Server } from "socket.io";

import buildApp from "./app.js";
import { prisma } from "./app/shared/prisma.js";
import { verifyCloudinary } from "./app/helper/fileUploader.js";
import { seedAdmin } from "./app/helper/seedAdmin.js";
import { registerChatGateway } from "./app/modules/chat/chat.gateway.js";
import config from "./app/config/index.js";

const SHUTDOWN_TIMEOUT_MS = 10_000;

const start = async (): Promise<void> => {
  const app = await buildApp();

  // Match the HTTP CORS rule in app.ts: "*" means any origin
  const socketOrigin = config.allowed_origins.includes("*")
    ? true
    : config.allowed_origins;

  // Attach Socket.IO directly to Fastify's underlying HTTP server
  const io = new Server(app.server, {
    cors: {
      origin: socketOrigin,
      credentials: true,
      methods: ["GET", "POST"],
    },
  });

  // Register authenticated chat gateway
  registerChatGateway(io);

  // Make io available inside Fastify
  app.decorate("io", io);

  // Drop socket clients first, so app.close() can close the HTTP server
  app.addHook("preClose", (done) => {
    io.local.disconnectSockets(true);
    done();
  });

  let isShuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    app.log.info(`⚠️ Received ${signal}. Shutting down gracefully...`);

    // Force exit if something hangs
    setTimeout(() => {
      app.log.error("Shutdown timed out, forcing exit");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();

    try {
      await app.close();
      app.log.info("✅ Fastify + Socket.io closed");

      await prisma.$disconnect();
      app.log.info("✅ Prisma disconnected");

      process.exit(0);
    } catch (error) {
      app.log.error(error);
      process.exit(1);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  process.on("unhandledRejection", (reason) => {
    app.log.error({ reason }, "Unhandled Rejection");
    process.exit(1);
  });

  process.on("uncaughtException", (error) => {
    app.log.error(error, "Uncaught Exception");
    process.exit(1);
  });

  try {
    // Connect Database
    await prisma.$connect();
    app.log.info("✅ Database connected");

    // Seed Default Admin
    await seedAdmin();
    app.log.info("✅ Admin seeding completed");

    try {
      await verifyCloudinary();
      app.log.info("✅ Cloudinary connected");
    } catch {
      app.log.warn("⚠️ Cloudinary connection failed – file uploads may not work");
    }

    // Start the server (Fastify owns the listen)
    const host = config.host || "0.0.0.0";
    await app.listen({ port: config.port, host });

    app.log.info(`🚀 Server running at http://${host}:${config.port}`);
    app.log.info(`📚 Swagger docs   → http://localhost:${config.port}/docs`);
    app.log.info(`🔌 Socket.io ready (JWT auth required)`);
    app.log.info(`🌍 Environment: ${config.node_env}`);
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
};

start();