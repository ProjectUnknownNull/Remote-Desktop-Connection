const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage
} = require("@whiskeysockets/baileys");

const sharp = require("sharp");
const { Image } = require("node-webpmux");
const P = require("pino");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);

const SESSION_DIR = "./session";
const PHONE_NUMBER = "628XXXXXXXXXX";

const PACK_NAME = "bot e tristan iki cok | @29zd dc";
const PACK_ID = "bot e tristan iki cok | @29zd dc";

const CANVAS = 512;
const MAX_BRAT_LENGTH = 300;
const MAX_FRAMES = 15;
const HOLD_FRAMES = 3;
const MAX_STICKER_SIZE = 500 * 1024;

let isStarting = false;
let reconnectTimer = null;
let bratModulePromise;
let soundStickerModulePromise;

// Load the Sound Sticker library only when .sa is used.
async function getSoundStickerSender() {
  if (!soundStickerModulePromise) {
    soundStickerModulePromise = import("wa-sound-sticker");
  }

  return await soundStickerModulePromise;
}

// ========================================
// BRAT RENDERER
// ========================================

async function getBratRenderer() {
  if (!bratModulePromise) {
    bratModulePromise = import("@ghuts/brat");
  }

  return await bratModulePromise;
}

// ========================================
// STICKER METADATA
// ========================================

function createExifData() {
  const metadata = {
    "sticker-pack-id": PACK_ID,
    "sticker-pack-name": PACK_NAME,
    "sticker-pack-publisher": "",
    emojis: []
  };

  const jsonBuffer = Buffer.from(
    JSON.stringify(metadata),
    "utf8"
  );

  const exifHeader = Buffer.from([
    0x49, 0x49, 0x2a, 0x00,
    0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57,
    0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00,
    0x00, 0x00
  ]);

  const exif = Buffer.concat([
    exifHeader,
    jsonBuffer
  ]);

  exif.writeUIntLE(jsonBuffer.length, 14, 4);

  return exif;
}

// Static WebP metadata
async function addStickerMetadata(webpBuffer) {
  const img = new Image();

  await img.load(webpBuffer);
  img.exif = createExifData();

  return await img.save(null);
}

// Animated WebP metadata.
// Add an EXIF RIFF chunk without rewriting animation frames.
function addAnimatedStickerMetadata(webpBuffer) {
  if (
    webpBuffer.toString("ascii", 0, 4) !== "RIFF" ||
    webpBuffer.toString("ascii", 8, 12) !== "WEBP"
  ) {
    throw new Error("Invalid animated WebP file.");
  }

  const output = Buffer.from(webpBuffer);

  let offset = 12;
  let foundVP8X = false;

  while (offset + 8 <= output.length) {
    const chunkType = output.toString("ascii", offset, offset + 4);
    const chunkSize = output.readUInt32LE(offset + 4);
    const dataOffset = offset + 8;

    if (dataOffset + chunkSize > output.length) {
      throw new Error("Invalid WebP chunk.");
    }

    if (chunkType === "VP8X") {
      if (chunkSize < 1) {
        throw new Error("Invalid VP8X chunk.");
      }

      // Enable the EXIF metadata feature flag.
      output[dataOffset] |= 0x08;
      foundVP8X = true;
      break;
    }

    offset = dataOffset + chunkSize + (chunkSize % 2);
  }

  if (!foundVP8X) {
    throw new Error("Animated WebP is missing VP8X.");
  }

  const exif = createExifData();

  const header = Buffer.alloc(8);
  header.write("EXIF", 0, 4, "ascii");
  header.writeUInt32LE(exif.length, 4);

  const padding = exif.length % 2
    ? Buffer.from([0])
    : Buffer.alloc(0);

  const exifChunk = Buffer.concat([
    header,
    exif,
    padding
  ]);

  const result = Buffer.concat([
    output,
    exifChunk
  ]);

  result.writeUInt32LE(result.length - 8, 4);

  return result;
}

// ========================================
// NORMAL IMAGE STICKER
// ========================================

async function createSticker(buffer) {
  const webpBuffer = await sharp(buffer)
    .resize(512, 512, {
      fit: "inside",
      withoutEnlargement: true
    })
    .webp({ quality: 80 })
    .toBuffer();

  return await addStickerMetadata(webpBuffer);
}

// ========================================
// STATIC BRAT STICKER
// ========================================

async function createBratSticker(text) {
  if (!text || !text.trim()) {
    throw new Error("BRAT text is empty.");
  }

  if (text.length > MAX_BRAT_LENGTH) {
    throw new Error("Maximum BRAT text length is 300 characters.");
  }

  const { renderBrat } = await getBratRenderer();

  const tempDir = "./tmp";

  fs.mkdirSync(tempDir, {
    recursive: true
  });

  const outputPath = path.join(
    tempDir,
    `brat-${crypto.randomUUID()}.png`
  );

  try {
    await renderBrat({
      text: text.trim(),
      out: outputPath,
      size: 1024,
      layout: "full",
      blur: 3.2
    });

    const {
      data,
      info
    } = await sharp(outputPath)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    let backgroundBrightness = 0;
    let samples = 0;

    for (let y = 0; y < 12; y++) {
      for (let x = 0; x < 12; x++) {
        const i = (y * info.width + x) * 4;

        const brightness =
          0.2126 * data[i] +
          0.7152 * data[i + 1] +
          0.0722 * data[i + 2];

        backgroundBrightness += brightness;
        samples++;
      }
    }

    backgroundBrightness /= samples;

    if (backgroundBrightness < 1) {
      throw new Error("Could not detect BRAT background.");
    }

    for (let i = 0; i < data.length; i += 4) {
      const brightness =
        0.2126 * data[i] +
        0.7152 * data[i + 1] +
        0.0722 * data[i + 2];

      const gray = Math.max(
        0,
        Math.min(
          255,
          Math.round(
            (brightness / backgroundBrightness) * 255
          )
        )
      );

      data[i] = gray;
      data[i + 1] = gray;
      data[i + 2] = gray;
      data[i + 3] = 255;
    }

    const webpBuffer = await sharp(data, {
      raw: {
        width: info.width,
        height: info.height,
        channels: 4
      }
    })
      .resize(512, 512, {
        fit: "fill"
      })
      .webp({ quality: 90 })
      .toBuffer();

    return await addStickerMetadata(webpBuffer);

  } finally {
    if (fs.existsSync(outputPath)) {
      fs.unlinkSync(outputPath);
    }
  }
}

// ========================================
// ANIMATED BRAT LAYOUT
// Adapted from Nantarachma/wa-sticker-bot
// Original repository: MIT License
// ========================================

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const PADDING = 25;
const TEXT_WIDTH = CANVAS - PADDING * 2;
const BRAT_FONT = "'Arial Narrow', Arial, sans-serif";
const BLUR_STD = 2.2;

function charWidth(character, fontSize) {
  const c = character.toLowerCase();

  if ("il1|!.,;:'\"".includes(c)) {
    return fontSize * 0.25;
  }

  if ("fjrt()[]".includes(c)) {
    return fontSize * 0.33;
  }

  if ("mw".includes(c)) {
    return fontSize * 0.60;
  }

  return fontSize * 0.47;
}

function wordWidth(word, fontSize) {
  let width = 0;

  for (const character of word) {
    width += charWidth(character, fontSize);
  }

  return width;
}

function wrapWords(words, fontSize) {
  const lines = [];

  let line = [];
  let lineWidth = 0;

  const spacing = fontSize * 0.25;

  for (const word of words) {
    const currentWidth = wordWidth(word, fontSize);

    const newWidth =
      lineWidth +
      (line.length > 0 ? spacing : 0) +
      currentWidth;

    if (newWidth > TEXT_WIDTH && line.length > 0) {
      lines.push(line);

      line = [word];
      lineWidth = currentWidth;
    } else {
      line.push(word);
      lineWidth = newWidth;
    }
  }

  if (line.length > 0) {
    lines.push(line);
  }

  return lines;
}

function calculateBratLayout(text) {
  const words = text.split(/\s+/).filter(Boolean);

  if (!words.length) {
    throw new Error("BRAT text is empty.");
  }

  const maxHeight = CANVAS - PADDING * 2;

  let best = null;
  let bestFill = 0;

  for (let fontSize = 200; fontSize >= 24; fontSize--) {
    const maxWord = Math.max(
      ...words.map(word => wordWidth(word, fontSize))
    );

    if (maxWord > TEXT_WIDTH) {
      continue;
    }

    const lineHeight = Math.round(fontSize * 1.15);
    const lines = wrapWords(words, fontSize);
    const totalHeight = lines.length * lineHeight;

    if (totalHeight <= maxHeight) {
      const fill = totalHeight / maxHeight;

      if (fill > bestFill) {
        bestFill = fill;

        best = {
          fontSize,
          lineHeight,
          lines
        };
      }
    }
  }

  return best || {
    fontSize: 24,
    lineHeight: 28,
    lines: wrapWords(words, 24)
  };
}

function renderBratLine(words, y, fontSize) {
  const base =
    `font-family="${BRAT_FONT}" ` +
    `font-size="${fontSize}px" ` +
    `fill="black" filter="url(#blur)"`;

  if (words.length === 1) {
    return `<text x="${PADDING}" y="${y}" ${base}>${escapeXml(words[0])}</text>`;
  }

  const widths = words.map(
    word => wordWidth(word, fontSize)
  );

  const totalWidth = widths.reduce(
    (sum, width) => sum + width,
    0
  );

  const gap =
    (TEXT_WIDTH - totalWidth) / (words.length - 1);

  let elements = "";
  let x = PADDING;

  for (let i = 0; i < words.length; i++) {
    elements +=
      `<text x="${x.toFixed(1)}" y="${y}" ${base}>` +
      `${escapeXml(words[i])}</text>`;

    x += widths[i] + gap;
  }

  return elements;
}

function buildBratSvg(text, fixedFontSize) {
  const words = text.split(/\s+/).filter(Boolean);

  const fontSize = fixedFontSize;
  const lineHeight = Math.round(fontSize * 1.15);
  const lines = wrapWords(words, fontSize);

  const totalHeight = lines.length * lineHeight;

  const startY =
    (CANVAS - totalHeight) / 2 +
    fontSize * 0.75;

  let textElements = "";

  for (let i = 0; i < lines.length; i++) {
    const y = startY + i * lineHeight;

    textElements += renderBratLine(
      lines[i],
      y,
      fontSize
    );
  }

  return `
    <svg
      width="${CANVAS}"
      height="${CANVAS}"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <filter
          id="blur"
          x="-20%"
          y="-20%"
          width="140%"
          height="140%"
        >
          <feGaussianBlur stdDeviation="${BLUR_STD}"/>
        </filter>
      </defs>

      <rect
        width="100%"
        height="100%"
        fill="white"
      />

      ${textElements}
    </svg>
  `;
}

// ========================================
// ANIMATED BRAT STICKER
// ========================================

async function createAnimatedBratSticker(text) {
  if (!text || !text.trim()) {
    throw new Error("BRAT text is empty.");
  }

  if (text.length > MAX_BRAT_LENGTH) {
    throw new Error("Maximum BRAT text length is 300 characters.");
  }

  const lower = text.trim().toLowerCase();

  const words = lower
    .split(/\s+/)
    .filter(Boolean);

  const finalLayout = calculateBratLayout(lower);

  // Keep font size consistent in every frame.
  const fixedFontSize = finalLayout.fontSize;

  const tempRoot = "./tmp";

  fs.mkdirSync(tempRoot, {
    recursive: true
  });

  const sessionId =
    `bratmove-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;

  const framesDir = path.join(tempRoot, sessionId);

  const outputPath = path.join(
    tempRoot,
    `${sessionId}.webp`
  );

  const framePaths = [];

  fs.mkdirSync(framesDir, {
    recursive: true
  });

  try {
    // Determine how many words appear per frame.
    const contentSlots = Math.min(
      words.length,
      MAX_FRAMES - HOLD_FRAMES
    );

    const step = Math.ceil(
      words.length / contentSlots
    );

    let frameIndex = 0;

    // Generate progressive word reveal frames.
    for (
      let wordCount = step;
      wordCount <= words.length;
      wordCount += step
    ) {
      const partialText = words
        .slice(0, Math.min(wordCount, words.length))
        .join(" ");

      const svg = buildBratSvg(
        partialText,
        fixedFontSize
      );

      const framePath = path.join(
        framesDir,
        `frame_${String(frameIndex).padStart(3, "0")}.png`
      );

      await sharp(Buffer.from(svg))
        .resize(CANVAS, CANVAS)
        .png()
        .toFile(framePath);

      framePaths.push(framePath);
      frameIndex++;
    }

    // Ensure the last frame contains the complete text.
    const lastText = words
      .slice(0, Math.min(
        frameIndex * step,
        words.length
      ))
      .join(" ");

    if (lastText !== lower) {
      const svg = buildBratSvg(
        lower,
        fixedFontSize
      );

      const framePath = path.join(
        framesDir,
        `frame_${String(frameIndex).padStart(3, "0")}.png`
      );

      await sharp(Buffer.from(svg))
        .resize(CANVAS, CANVAS)
        .png()
        .toFile(framePath);

      framePaths.push(framePath);
      frameIndex++;
    }

    // Hold the completed text for a few frames.
    const lastFrame = framePaths[framePaths.length - 1];

    for (let i = 0; i < HOLD_FRAMES; i++) {
      const framePath = path.join(
        framesDir,
        `frame_${String(frameIndex).padStart(3, "0")}.png`
      );

      fs.copyFileSync(lastFrame, framePath);

      framePaths.push(framePath);
      frameIndex++;
    }

    const fps = words.length <= 6 ? 3 : 5;

    async function encodeAnimation(quality) {
      const args = [
        "-y",
        "-hide_banner",
        "-loglevel", "error",

        "-framerate", String(fps),
        "-i", path.join(framesDir, "frame_%03d.png"),

        "-c:v", "libwebp_anim",
        "-lossless", "0",
        "-q:v", String(quality),
        "-loop", "0",
        "-preset", "default",
        "-an",

        "-f", "webp",
        outputPath
      ];

      await execFileAsync("ffmpeg", args, {
        timeout: 120000,
        maxBuffer: 10 * 1024 * 1024
      });
    }

    console.log(
      `[BRATMOVE] Encoding ${framePaths.length} frames...`
    );

    await encodeAnimation(60);

    let animatedBuffer = fs.readFileSync(outputPath);

    // Retry with lower quality if the file is too large.
    if (animatedBuffer.length > MAX_STICKER_SIZE) {
      console.log("[BRATMOVE] Reducing animation quality...");

      await encodeAnimation(40);

      animatedBuffer = fs.readFileSync(outputPath);
    }

    if (animatedBuffer.length > MAX_STICKER_SIZE) {
      throw new Error(
        "Animated sticker exceeds WhatsApp's 500 KB limit."
      );
    }

    return addAnimatedStickerMetadata(animatedBuffer);

  } catch (error) {
    console.error("[BRATMOVE ERROR]", error);

    throw error;

  } finally {
    for (const framePath of framePaths) {
      try {
        if (fs.existsSync(framePath)) {
          fs.unlinkSync(framePath);
        }
      } catch {}
    }

    try {
      fs.rmSync(framesDir, {
        recursive: true,
        force: true
      });
    } catch {}

    try {
      if (fs.existsSync(outputPath)) {
        fs.unlinkSync(outputPath);
      }
    } catch {}
  }
}

// ========================================
// WHATSAPP BOT
// ========================================

async function startBot() {
  if (isStarting) return;

  isStarting = true;

  console.log("\n================================");
  console.log("       V1 KYLE WHATSAPP BOT");
  console.log("================================");

  try {
    fs.mkdirSync(SESSION_DIR, {
      recursive: true
    });

    const { state, saveCreds } =
      await useMultiFileAuthState(SESSION_DIR);

    const sock = makeWASocket({
      auth: state,
      logger: P({ level: "silent" }),
      browser: ["V1 Kyle", "Chrome", "1.0.0"]
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on(
      "connection.update",
      ({ connection, lastDisconnect }) => {

        if (connection === "connecting") {
          console.log("[V1 KYLE] Connecting...");
        }

        if (connection === "open") {
          isStarting = false;

          console.log("[V1 KYLE] Connected!");
          console.log("[V1 KYLE] Bot is online!");
        }

        if (connection === "close") {
          isStarting = false;

          const statusCode =
            lastDisconnect?.error?.output?.statusCode;

          console.log("[CONNECTION CLOSED]", statusCode);

          if (statusCode !== DisconnectReason.loggedOut) {
            clearTimeout(reconnectTimer);

            reconnectTimer = setTimeout(
              startBot,
              5000
            );
          } else {
            console.log("[V1 KYLE] Logged out. Pair again.");
          }
        }
      }
    );

    // Pairing code
    if (!state.creds.registered) {
      if (PHONE_NUMBER === "628XXXXXXXXXX") {
        throw new Error(
          "Configure PHONE_NUMBER in index.js first."
        );
      }

      const code = await sock.requestPairingCode(
        PHONE_NUMBER.replace(/\D/g, "")
      );

      console.log("\n================================");
      console.log("       YOUR PAIRING CODE");
      console.log("================================");
      console.log("\n       " + code);
      console.log("\nWhatsApp > Linked Devices");
      console.log("Choose Link with phone number.");
    }

    // ====================================
    // MESSAGE HANDLER
    // ====================================

    sock.ev.on(
      "messages.upsert",
      async ({ messages, type }) => {

        if (type !== "notify") return;

        for (const msg of messages) {
          if (!msg.message || msg.key.fromMe) continue;

          const jid = msg.key.remoteJid;

          if (!jid || jid === "status@broadcast") {
            continue;
          }

          const message = msg.message;

          const text =
            message.conversation ||
            message.extendedTextMessage?.text ||
            "";

          const command = text.trim();

          // =================================
          // ANIMATED BRAT
          // =================================

          if (/^\.bratmove(?:\s|$)/i.test(command)) {
            const bratText = command
              .slice(".bratmove".length)
              .trim();

            if (!bratText) {
              await sock.sendMessage(
                jid,
                {
                  text: "Example: .bratmove hello world"
                },
                { quoted: msg }
              );

              continue;
            }

            try {
              console.log(
                "[BRATMOVE] Generating:",
                bratText
              );

              const sticker =
                await createAnimatedBratSticker(bratText);

              await sock.sendMessage(
                jid,
                { sticker },
                { quoted: msg }
              );

              console.log("[BRATMOVE] Animated sticker sent!");

            } catch (error) {
              console.error("[BRATMOVE ERROR]", error);

              await sock.sendMessage(
                jid,
                {
                  text: "Animated BRAT generation failed. Check FFmpeg and the console logs."
                },
                { quoted: msg }
              );
            }

            continue;
          }

          // =================================
          // STATIC BRAT
          // =================================

          if (/^\.brat(?:\s|$)/i.test(command)) {
            const bratText = command
              .slice(5)
              .trim();

            if (!bratText) {
              await sock.sendMessage(
                jid,
                {
                  text: "Example: .brat hello world"
                },
                { quoted: msg }
              );

              continue;
            }

            try {
              console.log("[BRAT] Generating:", bratText);

              const sticker =
                await createBratSticker(bratText);

              await sock.sendMessage(
                jid,
                { sticker },
                { quoted: msg }
              );

              console.log("[BRAT] Sticker sent!");

            } catch (error) {
              console.error("[BRAT ERROR]", error);

              await sock.sendMessage(
                jid,
                {
                  text: "BRAT generation failed. Please try again."
                },
                { quoted: msg }
              );
            }

            continue;
          }

          // =================================
// SOUND STICKER (.sa)
// Reply to a video that contains audio.
// =================================

if (command.toLowerCase() === ".sa") {
  const quoted =
    message.extendedTextMessage
      ?.contextInfo?.quotedMessage;

  const quotedVideo = quoted?.videoMessage;

  if (!quotedVideo) {
    await sock.sendMessage(
      jid,
      {
        text: "Reply to a video with .sa to create a Sound Sticker!"
      },
      { quoted: msg }
    );

    continue;
  }

  let videoPath = null;

  try {
    console.log("[SOUND STICKER] Downloading video...");

    const videoBuffer = await downloadMediaMessage(
      {
        key: msg.key,
        message: {
          videoMessage: quotedVideo
        }
      },
      "buffer",
      {},
      {
        logger: P({ level: "silent" }),
        reuploadRequest: sock.updateMediaMessage
      }
    );

    if (!Buffer.isBuffer(videoBuffer) || videoBuffer.length === 0) {
      throw new Error("Downloaded video is empty.");
    }

    // Avoid unexpectedly large temporary files.
    if (videoBuffer.length > 32 * 1024 * 1024) {
      throw new Error("Video is too large. Maximum supported input is 32 MB.");
    }

    const mime = String(quotedVideo.mimetype || "video/mp4")
      .split(";")[0]
      .toLowerCase();

    const extensionByMime = {
      "video/mp4": "mp4",
      "video/quicktime": "mov",
      "video/webm": "webm",
      "video/3gpp": "3gp",
      "video/x-matroska": "mkv",
      "video/x-msvideo": "avi"
    };

    const extension = extensionByMime[mime] || "mp4";
    const tempDir = path.resolve("./tmp");

    fs.mkdirSync(tempDir, { recursive: true });

    videoPath = path.join(
      tempDir,
      `sound-sticker-${crypto.randomUUID()}.${extension}`
    );

    fs.writeFileSync(videoPath, videoBuffer);

    console.log("[SOUND STICKER] Converting video and audio...");

    const { sendSoundSticker } = await getSoundStickerSender();

    const result = await sendSoundSticker(sock, jid, {
      filePath: videoPath,
      useVideoAudio: true,
      maxDurationSec: 30,
      durationSec: 30,
      fit: "contain",
      packName: PACK_NAME,
      publisher: "Tristan",
      emojis: ["🔊"],
      quoted: msg,
      logger: P({ level: "silent" })
    });

    if (!result?.hasAudio) {
      throw new Error("The video did not produce a Sound Sticker audio track.");
    }

    console.log(
      `[SOUND STICKER] Sent! WebP: ${result.webpBytes} bytes, audio: ${result.audioBytes} bytes, duration: ${result.audioSeconds}s`
    );

  } catch (error) {
    console.error("[SOUND STICKER ERROR]", error);

    await sock.sendMessage(
      jid,
      {
        text: "Failed to create Sound Sticker. Make sure the video has audio and try a shorter video."
      },
      { quoted: msg }
    );

  } finally {
    if (videoPath && fs.existsSync(videoPath)) {
      try {
        fs.unlinkSync(videoPath);
      } catch (cleanupError) {
        console.error("[SOUND STICKER CLEANUP ERROR]", cleanupError);
      }
    }
  }

  continue;
}

// =================================
// IMAGE TO STICKER
// =================================

if (command.toLowerCase() !== ".s") {
  continue;
}

const quoted =
  message.extendedTextMessage
    ?.contextInfo?.quotedMessage;

if (!quoted?.imageMessage) {
  await sock.sendMessage(
    jid,
    {
      text: "Reply to an image with .s!"
    },
    { quoted: msg }
  );

  continue;
}

try {
  console.log("[STICKER] Processing image...");

  const buffer = await downloadMediaMessage(
    {
      key: msg.key,
      message: {
        imageMessage: quoted.imageMessage
      }
    },
    "buffer",
    {},
    {
      logger: P({ level: "silent" }),
      reuploadRequest: sock.updateMediaMessage
    }
  );

  const sticker = await createSticker(buffer);

  await sock.sendMessage(
    jid,
    { sticker },
    { quoted: msg }
  );

  console.log("[STICKER] Created!");

} catch (error) {
  console.error("[STICKER ERROR]", error);

  await sock.sendMessage(
    jid,
    {
      text: "Failed to create sticker."
    },
    { quoted: msg }
  );
}
        }
      }
    );

  } catch (error) {
    isStarting = false;

    console.error("[STARTUP ERROR]", error);

    clearTimeout(reconnectTimer);

    reconnectTimer = setTimeout(
      startBot,
      10000
    );
  }
}

startBot();
