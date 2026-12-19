
const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");

const {
  AccessToken,
  RoomServiceClient
} = require("livekit-server-sdk");

const app = express();

// IMPORTANT: Render proxy configuration
app.set("trust proxy", 1);

app.use(express.json());

const PORT = process.env.PORT || 10000;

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
  throw new Error("Required environment variables are missing.");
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

// CORS
const allowedOrigins = (process.env.ALLOWED_ORIGIN || "")
  .split(",")
  .map(origin => origin.trim())
  .filter(Boolean);

app.use(cors({
  origin: allowedOrigins.length ? allowedOrigins : true,
  methods: ["GET", "POST"],
  allowedHeaders: ["Content-Type", "x-host-password"]
}));

// Rate limit
const limiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false
});

app.use("/api", limiter);

// Secure password comparison
function secureEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") {
    return false;
  }

  const first = Buffer.from(a);
  const second = Buffer.from(b);

  if (first.length !== second.length) {
    return false;
  }

  return crypto.timingSafeEqual(first, second);
}

// Host authentication
function hostOnly(req, res, next) {
  const password = req.headers["x-host-password"];

  if (!secureEqual(password, HOST_PASSWORD)) {
    return res.status(401).json({
      error: "Invalid host password"
    });
  }

  next();
}

// Check room
async function getRoomParticipants() {
  const participants = await roomService.listParticipants(ROOM_NAME);
  return participants;
}

// Check host
async function isHostPresent() {
  try {
    const participants = await getRoomParticipants();

    return participants.some(participant =>
      participant.identity.startsWith("host-")
    );
  } catch (error) {
    return false;
  }
}

// Create token
async function createToken(identity, name, isHost) {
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
    canPublish: true,
    canSubscribe: true,
    canPublishData: true
  });

  return await token.toJwt();
}

// Server status
app.get("/api/live/status", async (req, res) => {
  try {
    const hostPresent = await isHostPresent();

    res.json({
      online: hostPresent,
      hostPresent,
      hostName: HOST_NAME,
      message: hostPresent
        ? "Host is live"
        : "Host is not in the room"
    });
  } catch (error) {
    res.status(500).json({
      error: "Could not check live status"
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
      error: "Could not create host token"
    });
  }
});

// STUDENT TOKEN
app.post("/api/token/viewer", async (req, res) => {
  try {
    const { studentName, accessCode } = req.body;

    if (!secureEqual(accessCode, VIEWER_ACCESS_CODE)) {
      return res.status(401).json({
        error: "Incorrect access code"
      });
    }

    const cleanName = String(studentName || "").trim();

    if (
      cleanName.length < 2 ||
      cleanName.length > 40 ||
      /[\u0000-\u001F\u007F]/.test(cleanName)
    ) {
      return res.status(400).json({
        error: "Enter a valid name (2-40 characters)"
      });
    }

    const hostPresent = await isHostPresent();

    if (!hostPresent) {
      return res.status(403).json({
        error: "Host is not in the room"
      });
    }

    const identity = "student-" + crypto.randomUUID();

    const token = await createToken(
      identity,
      cleanName,
      false
    );

    res.json({
      success: true,
      token,
      serverUrl: LIVEKIT_URL,
      room: ROOM_NAME,
      studentName: cleanName,
      hostName: HOST_NAME
    });

  } catch (error) {
    console.error("Student token error:", error);

    res.status(500).json({
      error: "Could not create student token"
    });
  }
});

// HOST: PARTICIPANT LIST
app.get("/api/host/participants", hostOnly, async (req, res) => {
  try {
    const participants = await getRoomParticipants();

    const students = participants
      .filter(p => p.identity.startsWith("student-"))
      .map(p => ({
        name: p.name || "Student",
        identity: p.identity
      }));

    res.json({
      success: true,
      hostName: HOST_NAME,
      total: students.length,
      students
    });

  } catch (error) {
    res.status(500).json({
      error: "Could not get participants"
    });
  }
});

// END LIVE
app.post("/api/live/end", hostOnly, async (req, res) => {
  try {
    await roomService.deleteRoom(ROOM_NAME);

    res.json({
      success: true,
      message: "Live session ended"
    });

  } catch (error) {
    console.error("End live error:", error);

    res.status(500).json({
      error: "Could not end live session"
    });
  }
});

// Health check
app.get("/", (req, res) => {
  res.send("CreativeNest Live Backend is running!");
});

// Start server
app.listen(PORT, () => {
  console.log("CreativeNest server running on port " + PORT);
});
