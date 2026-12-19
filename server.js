
import express from "express";
import cors from "cors";
import { rateLimit } from "express-rate-limit";
import { timingSafeEqual, randomUUID } from "node:crypto";
import {
  AccessToken,
  RoomServiceClient
} from "livekit-server-sdk";

const app = express();

app.use(express.json({ limit: "10kb" }));
app.use(express.static("public"));

const {
  LIVEKIT_URL,
  LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET,
  HOST_PASSWORD,
  HOST_NAME = "CreativeNest Host",
  VIEWER_ACCESS_CODE,
  ALLOWED_ORIGIN,
  PORT = 10000
} = process.env;

const required = {
  LIVEKIT_URL,
  LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET,
  HOST_PASSWORD,
  VIEWER_ACCESS_CODE,
  ALLOWED_ORIGIN
};

for (const [name, value] of Object.entries(required)) {
  if (!value) throw new Error(`Missing environment variable: ${name}`);
}

if (!LIVEKIT_URL.startsWith("wss://")) {
  throw new Error("LIVEKIT_URL must start with wss://");
}

const LIVEKIT_HTTP_URL =
  LIVEKIT_URL.replace(/^wss:\/\//, "https://");

const ROOM_NAME = "creative-nest-live-class";

const roomService = new RoomServiceClient(
  LIVEKIT_HTTP_URL,
  LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET
);

app.use(cors({
  origin: ALLOWED_ORIGIN,
  methods: ["GET", "POST"],
  allowedHeaders: ["Content-Type", "x-host-password"]
}));

app.use("/api", rateLimit({
  windowMs: 60 * 1000,
  limit: 20
}));

function secureEqual(a, b) {
  const first = Buffer.from(String(a));
  const second = Buffer.from(String(b));

  return first.length === second.length &&
    timingSafeEqual(first, second);
}

function hostOnly(req, res, next) {
  const password = req.headers["x-host-password"];

  if (!secureEqual(password || "", HOST_PASSWORD)) {
    return res.status(401).json({
      error: "Host authentication failed"
    });
  }

  next();
}

async function isHostPresent() {
  try {
    const rooms = await roomService.listRooms([ROOM_NAME]);

    if (!rooms.some(room => room.name === ROOM_NAME)) {
      return false;
    }

    const participants =
      await roomService.listParticipants(ROOM_NAME);

    return participants.some(p =>
      p.identity.startsWith("host-")
    );
  } catch (error) {
    console.error("Host presence:", error.message);
    return false;
  }
}

// HEALTH
app.get("/health", (req, res) => {
  res.json({
    status: "online",
    service: "Creative Nest Live"
  });
});

// LIVE STATUS
app.get("/api/live/status", async (req, res) => {
  try {
    const hostPresent = await isHostPresent();

    res.json({
      success: true,
      hostPresent,
      hostName: HOST_NAME
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      hostPresent: false
    });
  }
});

// HOST TOKEN
app.post("/api/token/host", hostOnly, async (req, res) => {
  try {
    const rooms = await roomService.listRooms([ROOM_NAME]);

    if (!rooms.some(r => r.name === ROOM_NAME)) {
      await roomService.createRoom({
        name: ROOM_NAME,
        maxParticipants: 100,
        emptyTimeout: 300
      });
    }

    const token = new AccessToken(
      LIVEKIT_API_KEY,
      LIVEKIT_API_SECRET,
      {
        identity: `host-${randomUUID()}`,
        name: HOST_NAME,
        ttl: "1h"
      }
    );

    token.addGrant({
      roomJoin: true,
      room: ROOM_NAME,
      canPublish: true,
      canPublishData: true,
      canSubscribe: true
    });

    res.json({
      serverUrl: LIVEKIT_URL,
      roomName: ROOM_NAME,
      hostName: HOST_NAME,
      token: await token.toJwt()
    });

  } catch (error) {
    console.error("Host token error:", error.message);
    res.status(500).json({
      error: "Could not start live session"
    });
  }
});

// STUDENT TOKEN
app.post("/api/token/viewer", async (req, res) => {
  try {
    const { accessCode, studentName } = req.body || {};

    if (!secureEqual(accessCode || "", VIEWER_ACCESS_CODE)) {
      return res.status(401).json({
        error: "Invalid student access code"
      });
    }

    if (
      typeof studentName !== "string" ||
      studentName.trim().length < 2 ||
      studentName.trim().length > 40 ||
      /[\u0000-\u001F\u007F]/.test(studentName)
    ) {
      return res.status(400).json({
        error: "Enter a valid name (2-40 characters)"
      });
    }

    const cleanName = studentName.trim();

    const hostPresent = await isHostPresent();

    if (!hostPresent) {
      return res.status(409).json({
        error: "Host is not in the room",
        hostPresent: false
      });
    }

    const token = new AccessToken(
      LIVEKIT_API_KEY,
      LIVEKIT_API_SECRET,
      {
        identity: `student-${randomUUID()}`,
        name: cleanName,
        ttl: "1h"
      }
    );

    token.addGrant({
      roomJoin: true,
      room: ROOM_NAME,
      canPublish: true,
      canPublishData: true,
      canSubscribe: true
    });

    res.json({
      serverUrl: LIVEKIT_URL,
      roomName: ROOM_NAME,
      studentName: cleanName,
      hostName: HOST_NAME,
      token: await token.toJwt()
    });

  } catch (error) {
    console.error("Student token error:", error.message);
    res.status(500).json({
      error: "Could not create student token"
    });
  }
});

// HOST: GET CONNECTED STUDENTS
app.get(
  "/api/host/participants",
  hostOnly,
  async (req, res) => {
    try {
      const hostPresent = await isHostPresent();

      if (!hostPresent) {
        return res.json({
          success: true,
          hostName: HOST_NAME,
          students: [],
          total: 0
        });
      }

      const participants =
        await roomService.listParticipants(ROOM_NAME);

      const students = participants
        .filter(p => p.identity.startsWith("student-"))
        .map(p => ({
          name: p.name || "Unnamed Student",
          identity: p.identity,
          status: "Connected"
        }));

      res.json({
        success: true,
        hostName: HOST_NAME,
        students,
        total: students.length
      });

    } catch (error) {
      console.error("Participants error:", error.message);

      res.status(500).json({
        success: false,
        error: "Could not load participants"
      });
    }
  }
);

// END LIVE
app.post("/api/live/end", hostOnly, async (req, res) => {
  try {
    const rooms = await roomService.listRooms([ROOM_NAME]);

    if (rooms.some(r => r.name === ROOM_NAME)) {
      await roomService.deleteRoom(ROOM_NAME);
    }

    res.json({
      status: "Live session ended"
    });

  } catch (error) {
    console.error("End live error:", error.message);

    res.status(500).json({
      error: "Could not end live session"
    });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Creative Nest Live running on port ${PORT}`);
});
