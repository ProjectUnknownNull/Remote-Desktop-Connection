
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage
} = require("@whiskeysockets/baileys");

const sharp = require("sharp");
const P = require("pino");
const fs = require("fs");
const path = require("path");

const SESSION_DIR = "./session";

async function startBot() {
  if (!fs.existsSync(SESSION_DIR)) {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
  }

  const { state, saveCreds } =
    await useMultiFileAuthState(SESSION_DIR);

  const sock = makeWASocket({
    auth: state,
    logger: P({ level: "silent" }),
    printQRInTerminal: true,
    browser: ["V1 Kyle", "Chrome", "1.0.0"]
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === "open") {
      console.log("V1 Kyle connected!");
    }

    if (connection === "close") {
      const statusCode =
        lastDisconnect?.error?.output?.statusCode;

      if (statusCode !== DisconnectReason.loggedOut) {
        console.log("Reconnecting...");
        setTimeout(() => startBot(), 3000);
      } else {
        console.log("Logged out. Please authenticate again.");
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;

      const text =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        "";

      if (text.trim().toLowerCase() !== ".s") continue;

      const quoted =
        msg.message.extendedTextMessage?.contextInfo?.quotedMessage;

      if (!quoted) {
        await sock.sendMessage(msg.key.remoteJid, {
          text: "Reply sebuah gambar dengan .s!"
        }, { quoted: msg });
        continue;
      }

      try {
        const imageMessage =
          quoted.imageMessage
            ? {
                imageMessage: quoted.imageMessage
              }
            : null;

        if (!imageMessage) {
          await sock.sendMessage(msg.key.remoteJid, {
            text: "Yang kamu reply harus berupa gambar!"
          }, { quoted: msg });
          continue;
        }

        const buffer = await downloadMediaMessage(
          {
            key: msg.key,
            message: imageMessage
          },
          "buffer",
          {},
          {
            logger: P({ level: "silent" }),
            reuploadRequest: sock.updateMediaMessage
          }
        );

        const sticker = await sharp(buffer)
          .resize(512, 512, {
            fit: "inside",
            withoutEnlargement: true
          })
          .webp({ quality: 80 })
          .toBuffer();

        await sock.sendMessage(msg.key.remoteJid, {
          sticker
        }, { quoted: msg });

        console.log("Sticker created successfully!");

      } catch (error) {
        console.error("Sticker error:", error);

        await sock.sendMessage(msg.key.remoteJid, {
          text: "Gagal membuat sticker. Coba gambar lain."
        }, { quoted: msg });
      }
    }
  });
}

startBot().catch(console.error);
