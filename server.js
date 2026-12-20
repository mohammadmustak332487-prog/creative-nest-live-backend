
import express from "express";
import cors from "cors";
import { rateLimit } from "express-rate-limit";
import crypto from "node:crypto";

import {
  AccessToken,
  RoomServiceClient
} from "livekit-server-sdk";

const app = express();

app.set("trust proxy", 1);

app.use(cors());
app.use(express.json({ limit: "20kb" }));
app.use(express.static("public"));

const PORT = process.env.PORT || 7000;

const LIVEKIT_URL = process.env.LIVEKIT_URL;
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY;
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET;

const HOST_PASSWORD = process.env.HOST_PASSWORD;
const VIEWER_ACCESS_CODE = process.env.VIEWER_ACCESS_CODE;

const HOST_NAME = process.env.HOST_NAME || "CreativeNest Host";
const ROOM_NAME = "creative-nest-live-class";

if (
  !LIVEKIT_URL ||
  !LIVEKIT_API_KEY ||
  !LIVEKIT_API_SECRET ||
  !HOST_PASSWORD ||
  !VIEWER_ACCESS_CODE
) {
  throw new Error("Missing required environment variables");
}

if (!LIVEKIT_URL.startsWith("wss://")) {
  throw new Error("LIVEKIT_URL must start with wss://");
}

const LIVEKIT_HTTP_URL = LIVEKIT_URL.replace(/^wss:/, "https:");

const roomService = new RoomServiceClient(
  LIVEKIT_HTTP_URL,
  LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET
);

// RATE LIMIT

app.use("/api", rateLimit({
  windowMs: 60 * 1000,
  limit: 50,
  standardHeaders: "draft-8",
  legacyHeaders: false
}));

// JOIN REQUEST STORAGE

const joinRequests = new Map();
const REQUEST_EXPIRY = 5 * 60 * 1000;

function cleanRequests() {
  const now = Date.now();

  for (const [id, request] of joinRequests) {
    if (now - request.createdAt > REQUEST_EXPIRY) {
      joinRequests.delete(id);
    }
  }
}

// SECURE COMPARISON

function secureEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") {
    return false;
  }

  const x = Buffer.from(a);
  const y = Buffer.from(b);

  if (x.length !== y.length) return false;

  return crypto.timingSafeEqual(x, y);
}

// NAME VALIDATION

function cleanName(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

function validName(name) {
  return (
    name.length >= 2 &&
    name.length <= 40 &&
    !/[\u0000-\u001F\u007F]/.test(name)
  );
}

// HOST AUTHENTICATION

function hostOnly(req, res, next) {
  const password = req.headers["x-host-password"];

  if (!secureEqual(password, HOST_PASSWORD)) {
    return res.status(401).json({
      error: "Invalid host password"
    });
  }

  next();
}

// PARTICIPANTS

async function getParticipants() {
  return await roomService.listParticipants(ROOM_NAME);
}

async function isHostPresent() {
  try {
    const participants = await getParticipants();

    return participants.some(p =>
      p.identity.startsWith("host-")
    );

  } catch {
    return false;
  }
}

// TOKEN GENERATOR

async function createToken(
  identity,
  name,
  canPublish = true,
  canPublishData = true
) {
  const token = new AccessToken(
    LIVEKIT_API_KEY,
    LIVEKIT_API_SECRET,
    {
      identity,
      name,
      ttl: "2h"
    }
  );

  token.addGrant({
    roomJoin: true,
    room: ROOM_NAME,
    canPublish,
    canSubscribe: true,
    canPublishData
  });

  return await token.toJwt();
}

// HEALTH

app.get("/", (req, res) => {
  res.send("CreativeNest Live Backend is running!");
});

app.get("/health", (req, res) => {
  res.json({
    success: true,
    status: "online"
  });
});

// LIVE STATUS

app.get("/api/live/status", async (req, res) => {
  try {
    const hostPresent = await isHostPresent();

    res.json({
      online: hostPresent,
      hostPresent,
      hostName: HOST_NAME,
      message: hostPresent ? "Host is live" : "Host is offline"
    });

  } catch (error) {
    console.error("Status error:", error);

    res.status(500).json({
      error: "Status check failed"
    });
  }
});

// HOST TOKEN

app.post("/api/token/host", hostOnly, async (req, res) => {
  try {
    const rooms = await roomService.listRooms([ROOM_NAME]);

    if (!rooms.length) {
      await roomService.createRoom({
        name: ROOM_NAME,
        emptyTimeout: 300,
        maxParticipants: 100
      });
    }

    const identity = "host-" + crypto.randomUUID();

    const token = await createToken(
      identity,
      HOST_NAME,
      true,
      true
    );

    res.json({
      success: true,
      token,
      serverUrl: LIVEKIT_URL,
      room: ROOM_NAME,
      hostName: HOST_NAME
    });

  } catch (error) {
    console.error("Host token error:", error);

    res.status(500).json({
      error: "Host token creation failed"
    });
  }
});

// PUBLIC VIEWER TOKEN

app.post("/api/token/public", async (req, res) => {
  try {
    const viewerName = cleanName(req.body?.viewerName);

    if (!validName(viewerName)) {
      return res.status(400).json({
        error: "Name must be between 2 and 40 characters"
      });
    }

    if (!(await isHostPresent())) {
      return res.status(403).json({
        error: "Live is currently offline"
      });
    }

    const identity = "public-" + crypto.randomUUID();

    const token = await createToken(
      identity,
      viewerName,
      false,
      true
    );

    res.json({
      success: true,
      token,
      serverUrl: LIVEKIT_URL,
      room: ROOM_NAME,
      identity,
      viewerName
    });

  } catch (error) {
    console.error("Public token error:", error);

    res.status(500).json({
      error: "Could not create public viewer token"
    });
  }
});

// STUDENT JOIN REQUEST

app.post("/api/viewer/request", async (req, res) => {
  try {
    cleanRequests();

    const studentName = cleanName(req.body?.studentName);
    const accessCode = req.body?.accessCode;

    if (!secureEqual(accessCode, VIEWER_ACCESS_CODE)) {
      return res.status(401).json({
        error: "Incorrect access code"
      });
    }

    if (!validName(studentName)) {
      return res.status(400).json({
        error: "Enter a valid student name"
      });
    }

    if (!(await isHostPresent())) {
      return res.status(403).json({
        error: "Host is not in the room"
      });
    }

    const requestId = crypto.randomBytes(32).toString("hex");

    joinRequests.set(requestId, {
      name: studentName,
      status: "pending",
      createdAt: Date.now(),
      token: null,
      identity: null
    });

    res.json({
      success: true,
      requestId,
      status: "pending",
      message: "Waiting for host approval"
    });

  } catch (error) {
    console.error("Join request error:", error);

    res.status(500).json({
      error: "Could not send join request"
    });
  }
});

// STUDENT CHECK APPROVAL

app.get("/api/viewer/request/:requestId", (req, res) => {
  cleanRequests();

  const request = joinRequests.get(req.params.requestId);

  if (!request) {
    return res.status(404).json({
      error: "Request expired or not found"
    });
  }

  if (request.status === "rejected") {
    return res.json({
      success: true,
      status: "rejected"
    });
  }

  if (request.status === "pending") {
    return res.json({
      success: true,
      status: "pending"
    });
  }

  res.json({
    success: true,
    status: "approved",
    token: request.token,
    serverUrl: LIVEKIT_URL,
    room: ROOM_NAME,
    studentName: request.name,
    hostName: HOST_NAME
  });
});

// HOST REQUEST LIST

app.get("/api/host/requests", hostOnly, (req, res) => {
  cleanRequests();

  const requests = [];

  for (const [id, request] of joinRequests) {
    if (request.status === "pending") {
      requests.push({
        requestId: id,
        name: request.name,
        createdAt: request.createdAt
      });
    }
  }

  res.json({
    success: true,
    total: requests.length,
    requests
  });
});

// HOST APPROVE STUDENT

app.post(
  "/api/host/requests/:requestId/approve",
  hostOnly,
  async (req, res) => {
    try {
      cleanRequests();

      const request = joinRequests.get(req.params.requestId);

      if (!request || request.status !== "pending") {
        return res.status(404).json({
          error: "Pending request not found"
        });
      }

      if (!(await isHostPresent())) {
        return res.status(403).json({
          error: "Host is not live"
        });
      }

      const identity = "student-" + crypto.randomUUID();

      const token = await createToken(
        identity,
        request.name,
        true,
        true
      );

      request.status = "approved";
      request.token = token;
      request.identity = identity;

      res.json({
        success: true,
        message: request.name + " approved"
      });

    } catch (error) {
      console.error("Approval error:", error);

      res.status(500).json({
        error: "Could not approve request"
      });
    }
  }
);

// HOST REJECT STUDENT

app.post(
  "/api/host/requests/:requestId/reject",
  hostOnly,
  (req, res) => {
    cleanRequests();

    const request = joinRequests.get(req.params.requestId);

    if (!request || request.status !== "pending") {
      return res.status(404).json({
        error: "Pending request not found"
      });
    }

    request.status = "rejected";
    request.token = null;

    res.json({
      success: true,
      message: "Request rejected"
    });
  }
);

// HOST PARTICIPANTS
// STUDENTS + PUBLIC VIEWERS

app.get(
  "/api/host/participants",
  hostOnly,
  async (req, res) => {
    try {
      const participants = await getParticipants();

      const students = participants
        .filter(p =>
          p.identity.startsWith("student-") ||
          p.identity.startsWith("public-")
        )
        .map(p => ({
          name: p.name || "Viewer",
          identity: p.identity,
          type: p.identity.startsWith("public-")
            ? "Public Viewer"
            : "Student"
        }));

      res.json({
        success: true,
        hostName: HOST_NAME,
        total: students.length,
        students
      });

    } catch (error) {
      console.error("Participants error:", error);

      res.status(500).json({
        error: "Could not get participants"
      });
    }
  }
);

// HOST REMOVE STUDENT OR PUBLIC VIEWER

app.post(
  "/api/host/participants/remove",
  hostOnly,
  async (req, res) => {
    try {
      const identity = req.body?.identity;

      if (
        typeof identity !== "string" ||
        !/^(student|public)-[0-9a-f-]{36}$/i.test(identity)
      ) {
        return res.status(400).json({
          error: "Invalid viewer identity"
        });
      }

      const participants = await getParticipants();

      const target = participants.find(
        p => p.identity === identity
      );

      if (!target) {
        return res.status(404).json({
          error: "Viewer is not currently connected"
        });
      }

      await roomService.removeParticipant(
        ROOM_NAME,
        identity
      );

      // Invalidate matching approved request in memory
      for (const request of joinRequests.values()) {
        if (request.identity === identity) {
          request.status = "rejected";
          request.token = null;
        }
      }

      res.json({
        success: true,
        message: "Viewer removed successfully",
        identity
      });

    } catch (error) {
      console.error("Remove viewer error:", error);

      res.status(500).json({
        error: "Could not remove viewer"
      });
    }
  }
);

// END LIVE

app.post("/api/live/end", hostOnly, async (req, res) => {
  try {
    joinRequests.clear();

    await roomService.deleteRoom(ROOM_NAME);

    res.json({
      success: true,
      message: "Live session ended"
    });

  } catch (error) {
    console.error("End live error:", error);

    res.status(500).json({
      error: "Could not end live"
    });
  }
});

// START SERVER

app.listen(PORT, () => {
  console.log(`CreativeNest Live running on port ${PORT}`);
});
