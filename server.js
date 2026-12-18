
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
  if (!value) {
    throw new Error(`Missing environment variable: ${name}`);
  }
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

const limiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20
});

app.use("/api", limiter);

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

// CHECK HOST PRESENCE
async function isHostPresent() {
  try {
    const rooms = await roomService.listRooms([ROOM_NAME]);

    if (!rooms.some(room => room.name === ROOM_NAME)) {
      return false;
    }

    const participants =
      await roomService.listParticipants(ROOM_NAME);

    return participants.some(participant =>
      participant.identity.startsWith("host-")
    );

  } catch (error) {
    console.error("Host presence check:", error.message);
    return false;
  }
}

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
      message: hostPresent
        ? "Host is in the room"
        : "Host is not in the room"
    });

  } catch (error) {
    console.error("Live status error:", error.message);

    res.status(500).json({
      success: false,
      hostPresent: false,
      message: "Unable to check live status"
    });
  }
});

// HOST TOKEN
app.post("/api/token/host", hostOnly, async (req, res) => {
  try {
    const rooms = await roomService.listRooms([ROOM_NAME]);

    if (!rooms.some(room => room.name === ROOM_NAME)) {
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
    const { accessCode } = req.body || {};

    if (!secureEqual(accessCode || "", VIEWER_ACCESS_CODE)) {
      return res.status(401).json({
        error: "Invalid student access code"
      });
    }

    // CHECK IF HOST IS LIVE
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
      token: await token.toJwt()
    });

  } catch (error) {
    console.error("Student token error:", error.message);

    res.status(500).json({
      error: "Could not create student token"
    });
  }
});

// END LIVE
app.post("/api/live/end", hostOnly, async (req, res) => {
  try {
    const rooms = await roomService.listRooms([ROOM_NAME]);

    if (rooms.some(room => room.name === ROOM_NAME)) {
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
  console.log(
    `Creative Nest Live running on port ${PORT}`
  );
});
