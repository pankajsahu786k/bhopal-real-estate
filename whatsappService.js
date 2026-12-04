const { 
    default: makeWASocket, 
    DisconnectReason, 
    initAuthCreds, 
    BufferJSON,
    fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');
const mongoose = require('mongoose');
const pino = require('pino');
const QRCode = require('qrcode');

const { handlePropertyBot } = require('./propertyBot');
const { handlePersonalBot } = require('./personalBot');

let sock = null;
let currentQrData = null; 
let isWhatsAppConnected = false;
let isConnecting = false;

const ADMIN_TARGET_PHONE = "919399115595"; // 🔒 Exclusive Admin Number for Festival Broadcasts

const whatsappAuthSchema = new mongoose.Schema({
    _id: String,
    data: String
}, { collection: 'whatsapp_baileys_auth' });
const WhatsAppAuth = mongoose.models.WhatsAppAuth || mongoose.model('WhatsAppAuth', whatsappAuthSchema);

async function clearMongoAuthState() {
    try {
        await WhatsAppAuth.deleteMany({});
        console.log('🧹 Purana WhatsApp MongoDB session clear kar diya gaya!');
    } catch (err) {
        console.error('Clear Auth Error:', err.message);
    }
}

async function useMongoDBAuthState() {
    const writeData = async (id, data) => {
        const serialized = JSON.stringify(data, BufferJSON.replacer);
        await WhatsAppAuth.findByIdAndUpdate(id, { _id: id, data: serialized }, { upsert: true });
    };
    const readData = async (id) => {
        try {
            const doc = await WhatsAppAuth.findById(id);
            if (!doc || !doc.data) return null;
            return JSON.parse(doc.data, BufferJSON.reviver);
        } catch (err) { return null; }
    };
    const removeData = async (id) => {
        try { await WhatsAppAuth.findByIdAndDelete(id); } catch (err) {}
    };
    const creds = (await readData('creds')) || initAuthCreds();
    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const data = {};
                    await Promise.all(ids.map(async (id) => { data[id] = await readData(`${type}-${id}`); }));
                    return data;
                },
                set: async (data) => {
                    const tasks = [];
                    for (const category in data) {
                        for (const id in data[category]) {
                            const value = data[category][id];
                            const key = `${category}-${id}`;
                            tasks.push(value ? writeData(key, value) : removeData(key));
                        }
                    }
                    await Promise.all(tasks);
                }
            }
        },
        saveCreds: () => writeData('creds', creds)
    };
}

async function connectToWhatsApp(forceReset = false) {
    if (isConnecting && !forceReset) return;
    isConnecting = true;

    try {
        if (mongoose.connection.readyState !== 1) {
            await new Promise(resolve => mongoose.connection.once('connected', resolve));
        }

        if (forceReset) {
            isWhatsAppConnected = false;
            currentQrData = null;
            if (sock) {
                try { sock.end(); } catch (e) {}
                sock = null;
            }
            await clearMongoAuthState();
        }

        const { state, saveCreds } = await useMongoDBAuthState();
        const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1015901307] }));

        sock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            browser: ['Bhopal Properties', 'Chrome', '120.0.0'],
            syncFullHistory: false
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            try {
                if (type !== 'notify') return;
                const msg = messages[0];
                if (!msg.message) return;

                const senderPhone = msg.key.remoteJid || ''; 
                if (senderPhone.includes('@g.us') || senderPhone === 'status@broadcast') return;

                let m = msg.message;
                if (m.ephemeralMessage) m = m.ephemeralMessage.message;
                if (m.viewOnceMessage) m = m.viewOnceMessage.message;
                if (m.viewOnceMessageV2) m = m.viewOnceMessageV2.message;

                const rawText = (m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || '').trim();
                const messageText = rawText.toLowerCase();
                if (!messageText) return;

                const upperText = rawText.toUpperCase().trim();

                // 🎧 Check if it's a Customer Care Telecaller Command
                const isTelecallerCmd = (
                    upperText === 'START' || 
                    upperText === 'TASK' || 
                    upperText === 'TASKS' || 
                    upperText === 'NEXT' ||
                    upperText.includes('AJ KE TASK') || 
                    upperText.includes('AAJ KE TASK') || 
                    upperText.includes('AAJ KA TASK') ||
                    upperText.includes('AJ KA TASK') ||
                    upperText.startsWith('READ ') || 
                    upperText === 'LEAVE' ||
                    upperText === 'HOLD' || 
                    upperText.startsWith('HOLD ') || 
                    upperText === 'DONE' || 
                    upperText.startsWith('DONE ') || 
                    upperText.includes('TASK 1 DONE')
                );

                // 🪔 Check if it's an Admin Festival Wish Command
                const isFestivalWishCmd = messageText.startsWith('wish ');

                if (msg.key.fromMe && !isFestivalWishCmd && !isTelecallerCmd) return;

                console.log(`📩 Message Mila: "${rawText}" from ${senderPhone}`);

                const cleanSenderNumber = senderPhone.replace(/[^0-9]/g, '');
                const PORT = process.env.PORT || 3000;

                // 1. CUSTOMER CARE TELECALLER WHATSAPP COMMAND BRIDGE
                if (isTelecallerCmd) {
                    console.log(`🎧 [Telecaller Router] Forwarding command "${rawText}" to Support Queue...`);
                    await fetch(`http://127.0.0.1:${PORT}/api/support/whatsapp-command`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ 
                            senderPhone: cleanSenderNumber || senderPhone, 
                            messageText: rawText,
                            isTrustedBridge: true
                        })
                    }).catch(err => console.error("Telecaller Bridge Error:", err.message));
                    return;
                }

                // 2. ADMIN FESTIVAL WISH BROADCAST BRIDGE
                const isFromAdmin = cleanSenderNumber.includes('9399115595') || msg.key.fromMe || senderPhone.includes('@lid');
                if (isFestivalWishCmd && isFromAdmin) {
                    await fetch(`http://127.0.0.1:${PORT}/api/whatsapp/incoming-bot`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            senderPhone: ADMIN_TARGET_PHONE,
                            messageText: rawText
                        })
                    }).catch(() => {});
                    return;
                }

                // 3. TENANT INSTANT PAYMENT LINK RESEND ("1" or "LINK")
                if (messageText === '1' || messageText === 'link' || messageText.includes('payment link') || messageText.includes('link bhej')) {
                    await fetch(`http://127.0.0.1:${PORT}/api/whatsapp/incoming-bot`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            senderPhone: senderPhone,
                            messageText: rawText
                        })
                    }).catch(() => {});
                    return;
                }

                // 4. ROUTER: VIP PERSONAL BOT VS PROPERTY BOT
                const vipSpecialNumbers = [
                    '9575611622', 
                    '101155103338740', 
                    '7000931152', 
                    '97830882545707', 
                    '8827162824', 
                    '108070118121648'
                ]; 

                const isVip = vipSpecialNumbers.some(vip => senderPhone.includes(vip) || cleanSenderNumber.includes(vip));

                if (isVip) {
                    await handlePersonalBot(senderPhone, messageText, sendDirectWhatsApp);
                    console.log(`🤖 [Router] Routed to Personal Bot for VIP: ${senderPhone}`);
                } else {
                    await handlePropertyBot(senderPhone, messageText, sendDirectWhatsApp);
                    console.log(`🏢 [Router] Routed to Property Bot for Customer: ${senderPhone}`);
                }

            } catch (botErr) {
                console.error("Main Router Error:", botErr);
            }
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                isWhatsAppConnected = false;
                currentQrData = await QRCode.toDataURL(qr);
                console.log('📱 Naya WhatsApp QR Code generate ho gaya hai! /qr par scan karein.');
            }

            if (connection === 'close') {
                isWhatsAppConnected = false;
                isConnecting = false;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                console.log(`⚠️ WhatsApp Connection Closed (Code: ${statusCode})`);

                if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                    console.log('🚪 WhatsApp Logged Out! Purana session delete karke naya QR bana rahe hain...');
                    await clearMongoAuthState();
                    setTimeout(() => connectToWhatsApp(), 2000);
                } else {
                    setTimeout(() => connectToWhatsApp(), 3000);
                }
            } else if (connection === 'open') {
                isWhatsAppConnected = true;
                isConnecting = false;
                currentQrData = null;
                console.log('✅ WhatsApp Connected Successfully!');
            }
        });
    } catch (err) {
        isConnecting = false;
        console.error('WhatsApp Connect Error:', err.message);
    }
}

async function sendDirectWhatsApp(phone, text) {
    if (!sock || !isWhatsAppConnected) {
        console.log('⚠️ Message skip: WhatsApp abhi connected nahi hai.');
        return false;
    }
    try {
        let jid = phone.toString();
        if (!jid.includes('@')) {
            let cleanPhone = jid.replace(/[^0-9]/g, '');
            if (!cleanPhone.startsWith('91') && cleanPhone.length === 10) cleanPhone = '91' + cleanPhone;
            jid = `${cleanPhone}@s.whatsapp.net`;
        }
        await sock.sendMessage(jid, { text: text });
        return true;
    } catch (err) { 
        console.error('Send WA Error:', err.message);
        return false; 
    }
}

function getLatestQr() { return currentQrData; }
function getWhatsAppStatus() { return { isConnected: isWhatsAppConnected, hasQr: Boolean(currentQrData) }; }

module.exports = { connectToWhatsApp, sendDirectWhatsApp, getLatestQr, getWhatsAppStatus };