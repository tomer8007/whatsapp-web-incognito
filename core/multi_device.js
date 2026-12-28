// 
// Noise & Signal protocol handling
//

var MultiDevice = {};

var originalImportKey = crypto.subtle.importKey;

MultiDevice.initialize = function()
{
    MultiDevice.readKey = null;
    MultiDevice.readKeyImported = null;
    MultiDevice.writeKey = null;
    MultiDevice.writeKeyImported = null;
    MultiDevice.readCounter = 0;
    MultiDevice.writeCounter = 0;
    MultiDevice.readCounters = [0];
    MultiDevice.writeCounters = [0];
    MultiDevice.readCounterIndex = 0;
    MultiDevice.writeCounterIndex = 0;
    MultiDevice.incomingQueue = new PromiseQueue();
    MultiDevice.outgoingQueue = new PromiseQueue();

    // install our hook in order to discover the Noise keys
    // ("WACryptoDependencies").getCrypto().subtle.importKey
    window.crypto.subtle.importKey = async function(format, keyData, algorithm, extractable, keyUsages)
    {
        if (format == "raw" && algorithm == "AES-GCM" && keyData.length == 32 && extractable == false && keyUsages.length == 1)
        {
            var key = await originalImportKey.apply(window.crypto.subtle, ["raw", new Uint8Array(keyData), algorithm, false, ["decrypt", "encrypt"]]);

            if (keyUsages.includes("encrypt"))
            {
                MultiDevice.writeKey = keyData;
                MultiDevice.writeCounter = 0;
                MultiDevice.writeKeyImported = key;
                MultiDevice.writeCounters.push(0);
                console.log("WAIncognito: Noise encryption key has been replaced.");
            }
            else if (keyUsages.includes("decrypt"))
            {
                MultiDevice.readKey = keyData;
                MultiDevice.readKeyImported = key;
                MultiDevice.readCounter = 0;
                MultiDevice.readCounters.push(0);
                console.log("WAIncognito: Noise decryption key has been replaced.");
            }
        }
        // else if (format == "raw" && algorithm == "AES-GCM" && keyData.length == 32 && extractable == false && keyUsages.length == 2)
        // {
        //     // TODO: need to check if it makes sense to catch these kind of keys, that are imported in the start of the noise handshake
        //     //      called from WANoiseHandshake.start
               // I think it can be called too early, in case of openWebSocketsConcurrently, resetting the counters before a connection actually becomes succesfull
        //     //debugger;
        //     var key = await originalImportKey.apply(window.crypto.subtle, ["raw", new Uint8Array(keyData), algorithm, false, ["decrypt", "encrypt"]]);

        //     MultiDevice.writeKey = keyData;
        //     MultiDevice.writeCounter = 0;
        //     MultiDevice.writeKeyImported = key;
        //     MultiDevice.readKey = keyData;
        //     MultiDevice.readKeyImported = key;
        //     MultiDevice.readCounter = 0;
        //     console.log("WAIncognito: Noise keys were replaced, started handshake.");

        // }

        return originalImportKey.call(window.crypto.subtle, format, keyData, algorithm, extractable, keyUsages);
    };
};

MultiDevice.decryptNoisePacket = async function(payload, isIncoming = true)
{
    // relevant functions: WANoiseSocket.sendFrmae, onFrame
    var looksLikeHandshakePacket = MultiDevice.looksLikeHandshakePacket(payload);
    
    await MultiDevice.waitForNoiseKeyIfNeeded(looksLikeHandshakePacket);
    if (looksLikeHandshakePacket || MultiDevice.readKey == null) return null;

    // split to frames
    // WAFrameSocket.convertBufferedToFrames
    var binaryReader = new BinaryReader();
    binaryReader.writeBuffer(payload);
    binaryReader._readIndex = 0;


    var frames = [];
    while (binaryReader._readIndex + 3 < payload.byteLength)
    {
        var size = binaryReader.readUint8() << 16 | binaryReader.readUint16();
        var frame = binaryReader.readBuffer(size);

        var counterIndex = await MultiDevice.getGoodCounterIndexForDecryption(frame, isIncoming);
        var counter = isIncoming ? MultiDevice.readCounters[counterIndex]++ : MultiDevice.writeCounters[counterIndex]++;
        
        var frameInfo = {frame: frame, counter: counter, counterIndex: counterIndex};

        frames.push(frameInfo);
    }

    try
    {
        for (var i = 0; i < frames.length; i++)
        {
            var frameInfo = frames[i];
            
            var currentFrame = frameInfo.frame;
            var counter = frameInfo.counter;
            
            var key = isIncoming ? MultiDevice.readKeyImported : MultiDevice.writeKeyImported;
            var algorithmInfo = {name: "AES-GCM", iv: MultiDevice.counterToIV(counter), additionalData: new ArrayBuffer(0)};
    
            var decryptedFrame = await window.crypto.subtle.decrypt(algorithmInfo, key, currentFrame);
            var flags = new Uint8Array(decryptedFrame)[0];
            var decryptedFrameOpened = decryptedFrame.slice(1);
            if (flags & 2)
            {
                // zlib compressed. decompress
                decryptedFrameOpened = toArrayBuffer(pako.inflate(new Uint8Array(decryptedFrameOpened)));
            }
    
            frames[i] = {frame: decryptedFrameOpened, counter: counter, frameUncompressed: decryptedFrame};  
        }
    }
    catch (exception)
    {
        if (exception.name.includes("OperationError"))
        {
            // reverse the counter, in case this is another socket
            var failedFrame = frames[i];
            var countersArray = isIncoming ? MultiDevice.readCounters : MultiDevice.writeCounters;
            if (failedFrame && failedFrame.counterIndex != null && countersArray[failedFrame.counterIndex] != null)
            {
                countersArray[failedFrame.counterIndex]--;
            }

            var failedCounter = failedFrame ? failedFrame.counter : undefined;

            throw ("Couldn't decrypt Noise packet: wrong counter (" + failedCounter + ") in decryption, isIncoming: " + isIncoming);
        }
        else
        {
            console.error("Could not decrypt Noise packet");
            console.error(exception);
            waDebugBreak();
            throw exception;
        }
    }

    return frames;
};

MultiDevice.encryptAndPackNodesForSending = async function(nodesInfo, isIncoming = false)
{
    // convert to binary protocol
    var packetBinaryWriter = new BinaryWriter();
    for (var i = 0; i < nodesInfo.length; i++)
    {
        var nodeInfo = nodesInfo[i];
        var node = nodeInfo.node;
        var counter = nodeInfo.counter;
        var decryptedFrame = nodeInfo.decryptedFrame;

        var nodeBuffer = await nodeReaderWriter.encodeStanza(node);

        // encrypt it
        var data = await MultiDevice.encryptPacket(nodeBuffer, isIncoming, counter);

        // Serialize to Noise protocol
        var binaryStream = new BinaryReader();
        
        var size = data.byteLength;
        binaryStream.writeUint8(size >> 16);
        binaryStream.writeUint16(65535 & size);
        binaryStream.write(data);

        binaryStream._readIndex = 0;
        var serializedPacket =  binaryStream.readBuffer();

        packetBinaryWriter.pushBytes(serializedPacket);
    }

    return packetBinaryWriter.toBuffer();
}

MultiDevice.encryptPacket = async function(payload, isIncoming = true, counter = 0)
{    
    var keyData = isIncoming ? MultiDevice.readKey : MultiDevice.writeKey;
    var key = isIncoming ? MultiDevice.readKeyImported : MultiDevice.writeKeyImported;

    var algorithmInfo = {name: "AES-GCM", iv: MultiDevice.counterToIV(counter), additionalData: new ArrayBuffer(0)};
    return window.crypto.subtle.encrypt(algorithmInfo, key, payload)
    .catch(function(e) {
        console.error(e);
        //debugger;
    });
    
};

MultiDevice.sizeOfPacket = function(payload)
{
    var binaryReader = new BinaryReader();
    binaryReader.writeBuffer(payload);
    binaryReader._readIndex = 0;

    var size = binaryReader.readUint8() << 16 | binaryReader.readUint16();
    return size;
};


MultiDevice.decryptE2EMessagesFromMessageNode = async function(messageNode)
{
    var remoteJid = messageNode.attrs["jid"] ? messageNode.attrs["jid"] : messageNode.attrs["from"];
    var participant = messageNode.attrs["participant"];
    var participantLid = messageNode.attrs["participant_lid"];

    var fromJid = participant ? participant : remoteJid;
    fromJid = fromJid.toString();

    var decryptedMessages = [];
    var keyDistributionMessage = null;

    // get the storage
    var storageModule = requireWhatsAppAPI().SignalStore;
    storage = storageModule.getSignalProtocolStore();
    if (storage == undefined) 
    {
        storageModule.enableMemSignalStore();
        storage = storageModule.getSignalProtocolStore();
    }

    var childMessages = messageNode.content;
    for (var message of childMessages)
    {
        if (message.tag != "enc") continue;

        var ciphertext = message.content;
        var chiphertextType = message.attrs["type"];

        // decrypt the message
        var address = fromJid;
        var message = null;

        try
        {
            // d.getSignalProtocolStore)().loadSession(t);
            // t.decryptContent
            // decryptSignalProto
            switch (chiphertextType)
            {
                case "pkmsg":
                    // Pre-Key message, aka establishing new secure session
                    message = await MultiDevice.signalDecryptPrekeyWhisperMessage(ciphertext, storage, address);
                    break;
                case "msg":
                    // Regular message
                    message = await MultiDevice.signalDecryptWhisperMessage(ciphertext, storage, address);
                    break;
                case "skmsg":
                    // Sender Key message, aka group message
                    message = await MultiDevice.signalDecryptSenderKeyMessage(ciphertext, storage, remoteJid, address, keyDistributionMessage);
                    break;
            }
        }
        catch (e)
        {
            console.warn("WhatsIncognito: Skipping decryption of " + chiphertextType + " from " + address + " due to exception.");
            console.warn(e);
            if (e.name) console.warn(e.name);
            continue;
        }
        
        // unpad the message
        if (message == null) continue; 
        message = new Uint8Array(message);
        var padLength = message.length > 0 ? message[message.length - 1] : 0;
        if (padLength > 0 && padLength <= message.length)
        {
            message = new Uint8Array(message.buffer, message.byteOffset, message.length - padLength);
        }
    
        var decryptedMessage = Message.read(new Pbf(message));
        decryptedMessages.push(decryptedMessage);

        if (decryptedMessage.senderKeyDistributionMessage)
        {
            var keyDistributionMessage = decryptedMessage.senderKeyDistributionMessage.axolotlSenderKeyDistributionMessage;
            keyDistributionMessage = MultiDevice.signalGetKeyDistributionMessage(keyDistributionMessage);
        }
    }

    return decryptedMessages;
}

//
// WhatsApp's own API object is created lazily (exposeWhatsAppAPI in interception.js) and its modules may not be loaded yet during the
// first frames after startup. These helpers never throw a ReferenceError and never leave a half-built API behind.
//
var WHATSAPP_API_NOT_READY = "WhatsAppAPI is not ready yet";

// the API, trying to expose it once if needed; null while WhatsApp's modules are not loaded
function lazyWhatsAppAPI()
{
    try
    {
        if (window.WhatsAppAPI && window.WhatsAppAPI.Communication) return window.WhatsAppAPI;
        if (typeof exposeWhatsAppAPI == "function") exposeWhatsAppAPI();
        return window.WhatsAppAPI && window.WhatsAppAPI.Communication ? window.WhatsAppAPI : null;
    }
    catch (e)
    {
        window.WhatsAppAPI = undefined; // do not keep a half-built object: the next frame tries again
        return null;
    }
}

// like lazyWhatsAppAPI, but throws the "not ready" error that the packet hooks log once and pass through
function requireWhatsAppAPI()
{
    var api = lazyWhatsAppAPI();
    if (!api) throw new Error(WHATSAPP_API_NOT_READY);
    return api;
}

// true for the errors above (including the ReferenceError of older code paths)
function isWhatsAppAPINotReady(exception)
{
    var text = String(exception && exception.message ? exception.message : exception);
    return text.indexOf(WHATSAPP_API_NOT_READY) > -1 || /WhatsAppAPI is not defined/.test(text);
}

//
// Signal related code
//

function makePqAddressKey(baseKey)
{
    var str = String(baseKey || "");
    if (!str || str.indexOf("_pq.") > -1) return null;
    if (/\.\d+$/.test(str)) return str.replace(/(\.\d+)$/, "_pq$1");
    return str + "_pq";
}

function makePqAddressObject(baseAddr, pqKey)
{
    if (!baseAddr || typeof baseAddr != "object") return pqKey;
    try
    {
        var clone = Object.assign(Object.create(Object.getPrototypeOf(baseAddr)), baseAddr);
        if (typeof clone.name == "string" && !clone.name.endsWith("_pq")) clone.name = clone.name + "_pq";
        clone.toString = function() { return pqKey; };
        return clone;
    }
    catch (e)
    {
        return pqKey;
    }
}

async function tryLoadSessionVariants(storage, baseAddr)
{
    var results = [];
    var seenKeys = new Set();

    async function probe(addr, labelKey)
    {
        if (!addr || seenKeys.has(labelKey)) return;
        seenKeys.add(labelKey);
        try
        {
            var sess = await storage.loadSession(addr);
            if (sess != null)
            {
                results.push({ lidAddress: addr, addressKey: labelKey, sessionObject: sess });
            }
        }
        catch (e) { /* try next variant */ }
    }

    var baseKey = String(baseAddr);
    var pqKey = makePqAddressKey(baseKey);

    // Prefer post-quantum (_pq) session when present, since upgraded contacts send on _pq even if an old classic session remains
    if (pqKey)
    {
        await probe(pqKey, pqKey);
        if (results.length == 0 && typeof baseAddr == "object")
        {
            await probe(makePqAddressObject(baseAddr, pqKey), pqKey);
        }
    }
    await probe(baseAddr, baseKey);
    return results;
}

async function loadCandidateSignalSessions(storage, api, address)
{
    var widAddress = api.WAWebWidFactory.createDeviceWidOrThrow(address);
    var lidAddress = api.WAWebSignalCommonUtils.createSignalAddress(widAddress, false);
    var sessions = await tryLoadSessionVariants(storage, lidAddress);
    return { primaryAddress: lidAddress, sessions: sessions };
}

MultiDevice.signalDecryptWhisperMessage = async function(whisperMessageBuffer, storage, address)
{
    var api = requireWhatsAppAPI();
    var loaded = await loadCandidateSignalSessions(storage, api, address);
    var sessions = loaded.sessions;
    if (sessions.length == 0)
    {
        console.error("Can't get session for " + address.toString());
        waDebugBreak();
        throw new Error("Can't get session for " + address.toString());
    }

    var version = (new Uint8Array(whisperMessageBuffer))[0];
    var messageProto = whisperMessageBuffer.slice(1, whisperMessageBuffer.byteLength - 8);
    var whisperMessage = WhisperMessage.read(new Pbf(messageProto));

    var lastException = null;
    for (var s = 0; s < sessions.length; s++)
    {
        var sessionObject = sessions[s].sessionObject;
        try
        {
            var chainKey = null; var chainCounter = -1; var messageKeys = {};

            var recvChains = sessionObject.recvChains;
            var chainIndex = recvChains.findIndex((e => isEqualArray(e.ratchetPubKey,whisperMessage.ephemeralKey)))
            if (chainIndex != -1)
            {
                var currentChain = recvChains[chainIndex];
                chainKey = currentChain.chainKey;
                chainCounter = currentChain.nextMsgIndex;
                messageKeys = currentChain.unusedMsgKeys;
            }
            else
            {
                // calculate new chain, see decryptMsgFromSession -> calculateRatchet, makeFreshRecvChain
                var chainKeyData = await MultiDevice.calculateNewChainKey(sessionObject.rootKey, whisperMessage.ephemeralKey, 
                                                                        sessionObject.sendChain.ratchetKey.privateKey);
                chainKey = chainKeyData.key;
                chainCounter = chainKeyData.counter;
            }

            var messageKey = await MultiDevice.signalGetMessageKey(chainKey, chainCounter, whisperMessage.counter, messageKeys);
            var keys = await libsignal.HKDF.deriveSecrets(messageKey, new ArrayBuffer(32), "WhisperMessageKeys");
            var plaintext = await libsignal.crypto.decrypt(keys[0], toArrayBuffer(whisperMessage.ciphertext), keys[2].slice(0, 16));
            return plaintext;
        }
        catch (exception)
        {
            lastException = exception;
        }
    }

    console.error("E2E plaintext decryption failed.")
    waDebugBreak();
    throw lastException;
}

// decryptPkMsg
MultiDevice.signalDecryptPrekeyWhisperMessage = async function(prekeyWhisperMessageBuffer, storage, address)
{
    var api = requireWhatsAppAPI();
    var loaded = await loadCandidateSignalSessions(storage, api, address);
    var lidAddress = loaded.sessions.length > 0 ? loaded.sessions[0].lidAddress : loaded.primaryAddress;

    var version = (new Uint8Array(prekeyWhisperMessageBuffer))[0];
    var messageProto = prekeyWhisperMessageBuffer.slice(1, prekeyWhisperMessageBuffer.byteLength);
    var prekeyMessage = PreKeyWhisperMessage.read(new Pbf(messageProto));

    var ourIdentityKey = await storage.getIdentityKeyPair();
    var ourEphemeralKey = await storage.loadPreKey(prekeyMessage.preKeyId); // preKeyPair
    var ourSignedKey = await storage.loadSignedPreKey(prekeyMessage.signedPreKeyId);

    version = (new Uint8Array(prekeyMessage.message))[0];
    messageProto = prekeyMessage.message.slice(1, prekeyMessage.message.byteLength - 8);
    var whisperMessage = WhisperMessage.read(new Pbf(messageProto));

    async function decryptWithChain(whisperMessage, chainData, unusedKeys)
    {
        var messageKey = await MultiDevice.signalGetMessageKey(chainData.key, chainData.counter, whisperMessage.counter, unusedKeys);
        var keys = await libsignal.HKDF.deriveSecrets(messageKey, new ArrayBuffer(32), "WhisperMessageKeys");
        return await libsignal.crypto.decrypt(keys[0], toArrayBuffer(whisperMessage.ciphertext), keys[2].slice(0, 16));
    }

    async function deriveNewSessionChain(prekeyMessage, whisperMessage, ourIdentityKey, ourEphemeralKey, ourSignedKey)
    {
        if (!ourIdentityKey || !ourSignedKey || !prekeyMessage.baseKey || !prekeyMessage.identityKey)
            throw new Error("Missing X3DH keys for new session decryption");

        var sharedSecret = (ourEphemeralKey === undefined || prekeyMessage.baseKey === undefined) ?
                            new Uint8Array(32 * 4) : new Uint8Array(32 * 5);
        for (var i = 0; i < 32; i++) {
            sharedSecret[i] = 0xff;
        }

        var ecRes = new Array();
        ecRes[0] = await libsignal.Curve.async.calculateAgreement(prekeyMessage.baseKey, ourIdentityKey.privKey);
        ecRes[1] = await libsignal.Curve.async.calculateAgreement(prekeyMessage.identityKey, ourSignedKey.privKey);
        ecRes[2] = await libsignal.Curve.async.calculateAgreement(prekeyMessage.baseKey, ourSignedKey.privKey);
        sharedSecret.set(new Uint8Array(ecRes[0]), 32 * 2);
        sharedSecret.set(new Uint8Array(ecRes[1]), 32);
        sharedSecret.set(new Uint8Array(ecRes[2]), 32 * 3);
        if (ourEphemeralKey !== undefined && prekeyMessage.baseKey !== undefined) {
            var ecRes4 = await libsignal.Curve.async.calculateAgreement(prekeyMessage.baseKey, ourEphemeralKey.privKey);
            sharedSecret.set(new Uint8Array(ecRes4), 32 * 4);
        }
        var masterKey = await libsignal.HKDF.deriveSecrets(sharedSecret.buffer, new ArrayBuffer(32), "WhisperText");
        var rootKey = masterKey[0];

        // calculate new ratchet
        sharedSecret = await libsignal.Curve.async.calculateAgreement(whisperMessage.ephemeralKey, ourSignedKey.privKey);
        var keys = await libsignal.HKDF.deriveSecrets(sharedSecret, rootKey, "WhisperRatchet");
        return {key: keys[1], counter: -1};
    }

    // Collect all candidate sessions (both _pq and classic, plus rotated prevSessions)
    var candidateSessions = [];
    for (var i = 0; i < loaded.sessions.length; i++)
    {
        var sess = loaded.sessions[i].sessionObject;
        if (!sess) continue;
        candidateSessions.push(sess);
        if (Array.isArray(sess.prevSessions))
        {
            for (var p = 0; p < sess.prevSessions.length; p++)
            {
                if (sess.prevSessions[p]) candidateSessions.push(sess.prevSessions[p]);
            }
        }
    }

    var lastException = null;

    // 1. Try matching an existing recvChain across all candidate sessions (current + prevSessions)
    for (var s = 0; s < candidateSessions.length; s++)
    {
        var sessionObject = candidateSessions[s];
        var recvChains = sessionObject.recvChains || [];
        var chainIndex = recvChains.findIndex((e => isEqualArray(e.ratchetPubKey, whisperMessage.ephemeralKey)));
        if (chainIndex != -1)
        {
            var currentChain = recvChains[chainIndex];
            try
            {
                return await decryptWithChain(whisperMessage, {key: currentChain.chainKey, counter: currentChain.nextMsgIndex}, currentChain.unusedMsgKeys);
            }
            catch (chainException)
            {
                lastException = chainException;
            }
        }
    }

    // 2. Try establishing a fresh X3DH session from the PreKeyWhisperMessage
    try
    {
        var newSessionChain = await deriveNewSessionChain(prekeyMessage, whisperMessage, ourIdentityKey, ourEphemeralKey, ourSignedKey);
        return await decryptWithChain(whisperMessage, newSessionChain, {});
    }
    catch (x3dhException)
    {
        lastException = x3dhException;
    }

    // 3. Fall back to advancing the DH ratchet on any candidate session
    for (var r = 0; r < candidateSessions.length; r++)
    {
        var candidate = candidateSessions[r];
        if (!candidate.rootKey || !candidate.sendChain || !candidate.sendChain.ratchetKey) continue;
        try
        {
            var ratchetChain = await MultiDevice.calculateNewChainKey(
                candidate.rootKey,
                whisperMessage.ephemeralKey,
                candidate.sendChain.ratchetKey.privateKey
            );
            return await decryptWithChain(whisperMessage, ratchetChain, {});
        }
        catch (ratchetException)
        {
            lastException = ratchetException;
        }
    }

    console.error("E2E plaintext decryption failed at signalDecryptPrekeyWhisperMessage. candidate sessions: " + candidateSessions.length);
    console.error("session address: " + lidAddress);
    waDebugBreak();
    throw lastException || new Error("Could not decrypt pkmsg for " + lidAddress);
}

MultiDevice.signalDecryptSenderKeyMessage = async function(senderKeyMessageBuffer, storage, groupId, address, keyDistributionMessage)
{
    var api = requireWhatsAppAPI();
    var widAdress = api.WAWebSignalCommonUtils.createSignalAddress(api.WAWebWidFactory.createDeviceWidOrThrow(address), false);
    var senderKeyName = `${groupId}::${widAdress}`; // createSignalLikeSenderKeyName
    var senderKey = await storage.loadSenderKey(senderKeyName);

    var version = new Uint8Array(senderKeyMessageBuffer)[0];
    var messageProto = senderKeyMessageBuffer.slice(1, senderKeyMessageBuffer.byteLength - 64);
    var senderKeyMessage = SenderKeyMessage.read(new Pbf(messageProto));
    var id = senderKeyMessage.id;
    
    var chainKey = null; var chainMsgCounter = -1; var messageKeys = {};

    if (senderKey)
    {
        // version 2
        for (var e = 0; e < senderKey.senderKeyStates.length; e++)
        {
            if (senderKey.senderKeyStates[e].senderKeyId === id) 
            {
                chainKey =  senderKey.senderKeyStates[e].senderKeyChainKey.chainKey;
                chainMsgCounter = senderKey.senderKeyStates[e].senderKeyChainKey.nextMsgIndex;
                break; 
            }
        }
    }
    
    if (chainKey == null && keyDistributionMessage) // && keyDistributionMessage.id == id
    {
        chainKey = keyDistributionMessage.chainKey;
        chainMsgCounter = keyDistributionMessage.iteration;
    }

    if (chainKey == null) 
    { 
        console.warn("Session not found for " + senderKeyName); 
        return null;
    }

    var messageKey = await MultiDevice.signalGetMessageKey(chainKey, chainMsgCounter, senderKeyMessage.iteration, messageKeys, true);
            
    var keys = await libsignal.HKDF.deriveSecrets(messageKey, new ArrayBuffer(32), "WhisperGroup");
    var key = new Uint8Array(32);
    key.set(new Uint8Array(keys[0].slice(16))); key.set(new Uint8Array(keys[1].slice(0, 16)), 16);
    var iv = keys[0].slice(0, 16);
    var plaintext = await libsignal.crypto.decrypt(key.buffer, senderKeyMessage.ciphertext, iv);
    // plaintext makes sense? good.
    return plaintext;
}

MultiDevice.signalGetKeyDistributionMessage = function(keyDistributionMessageBuffer)
{
    var version = new Uint8Array(keyDistributionMessageBuffer)[0];
    var messageProto = keyDistributionMessageBuffer.slice(1, keyDistributionMessageBuffer.byteLength);
    var senderKeyMessage = WhisperSenderKeyDistributionMessage.read(new Pbf(messageProto));

    return senderKeyMessage;
}

// new ratchet: root key -> chain key
MultiDevice.calculateNewChainKey = async function(rootKey, ratchetPubKey, ratchetPrivKey)
{
    if (!(ratchetPrivKey instanceof ArrayBuffer))
        ratchetPrivKey = toArrayBuffer(ratchetPrivKey);

    var sharedSecret = await libsignal.Curve.async.calculateAgreement(ratchetPubKey, ratchetPrivKey);
    var keys = await libsignal.HKDF.deriveSecrets(sharedSecret, rootKey, "WhisperRatchet");

    return {key: keys[1], counter: -1};
}

MultiDevice.signalGetMessageKey = async function(chainKey, chainMsgCounter, counter, messageKeys={}, isSenderKey=false)
{
    if (messageKeys && messageKeys[counter] != undefined) 
    {
        // already calculated
        return messageKeys[counter];
    }

    if (counter < chainMsgCounter) 
    {
        console.warn("Possible duplicated message (counter < chain message counter)"); // look in messageKeys?
        throw "possbile duplicated message";
    }

    var messageKey = null;
    
    //if (counter == chainMsgCounter || isSenderKey)
    if (chainMsgCounter != -1)
    {
        // the message key should be already calculated, but sometimes it seems not
        counter++;
    }
    
    for (var i = chainMsgCounter; i < counter; i++)
    {
        messageKey = await MultiDevice.HMAC_SHA256(toArrayBuffer(new Uint8Array([0x1])), chainKey);
        chainKey = await MultiDevice.HMAC_SHA256(toArrayBuffer(new Uint8Array([0x2])), chainKey);
    }

    return messageKey;
}

//
// Helper functions
//

MultiDevice.getGoodCounterIndexForDecryption = async function(currentFrame, isIncoming)
{
    // we'll try to decrypt the frame with all the counters, to see which one is the counter that belongs to the current socket
    var mainCounter = isIncoming ? MultiDevice.readCounters[MultiDevice.readCounterIndex] : MultiDevice.writeCounters[MultiDevice.writeCounterIndex];
    var key = isIncoming ? MultiDevice.readKeyImported : MultiDevice.writeKeyImported;

    var foundCounterIndex = -1;

    // Prepeare the known tracked counters,
    var countersArray = isIncoming ? MultiDevice.readCounters : MultiDevice.writeCounters;

    for (var i = 0; i < countersArray.length; i++)
    {
        var counter = countersArray[i];

        var isCounterCorrect = await MultiDevice.testFrameDecryption(counter, key, currentFrame);
        if (isCounterCorrect)
        {
            // decryption seemed successful
            foundCounterIndex = i;
            // remember the good one
            if (isIncoming)
            {
                MultiDevice.readCounterIndex = i;
            }
            else
            {
                MultiDevice.writeCounterIndex = i;
            }

            break;
        }
    }

    if (foundCounterIndex == -1)
    {
        // try the one stolen from within WA's javascript state
        var api = lazyWhatsAppAPI(); // null this early: skip this fallback quietly, counter detection continues on the next frame
        if (api && api.Communication.socket)
        {
            var counter = isIncoming ? api.Communication.socket.$7 : api.Communication.socket.$8;
            if (await MultiDevice.testFrameDecryption(counter, key, currentFrame))
            {
                // add this counter
                if (isIncoming) 
                {
                    MultiDevice.readCounters.push(api.Communication.socket.$7);
                    foundCounterIndex = MultiDevice.readCounters.length - 1;
                }
                else
                {
                    MultiDevice.writeCounters.push(api.Communication.socket.$8);
                    foundCounterIndex = MultiDevice.writeCounters.length - 1;
                }
            }
        }
       
    }

    if (foundCounterIndex == -1)
    {
        console.warn("WAIncongito: decryption is not working, COUNTER PROBLEM");
        throw "Couldn't get the correct counter (isIncoming: " + isIncoming + ")" 
    }

    return foundCounterIndex;
}

MultiDevice.testFrameDecryption = async function(counter, key, currentFrame)
{
    var algorithmInfo = {name: "AES-GCM", iv: MultiDevice.counterToIV(counter), additionalData: new ArrayBuffer(0)};

    try
    {
        var decryptedFrame = await window.crypto.subtle.decrypt(algorithmInfo, key, currentFrame);
    }
    catch (exception)
    {
        if (exception.name.includes("OperationError"))
        {
            // wrong counter
            return false;
        }
        else
            throw exception;
    }

    return true;
}

MultiDevice.HMAC_SHA256 = async function(toSign, key)
{
    var importedKey = await window.crypto.subtle.importKey("raw", key, {name: "HMAC", hash: {name: "SHA-256"} }, false, ["sign", "verify"]);
    var signature = await window.crypto.subtle.sign("HMAC", importedKey, toSign);
    return signature;
}

MultiDevice.enqueuePromise = async function(promise, argument, isIncoming = false)
{
    var queue = isIncoming ? MultiDevice.incomingQueue : MultiDevice.outgoingQueue;
    return queue.enqueue(promise, argument);
};

MultiDevice.numPacketsSinceHandshake = 0;
MultiDevice.looksLikeHandshakePacket = function(payload)
{
    // Noise protocol handshake flow:
    //    --> e                                                             [client hello]
    //    <-- e, s (encrypted), payload (encrypted NoiseCertificate)        [server hello]
    //    --> s (encrypted public key), payload (encrypted ClientPayload)   [client finish]
    // https://noiseprotocol.org/noise.html#handshake-patterns
    // relevenat functions: WAWebOpenChatSocket, WANoiseHandshake

    if (payload.byteLength < 8)
    {
        console.log("WAIncognito: got small packet:");
        console.log(payload);
        return true;
    }

    var binaryReader = new BinaryReader();
    binaryReader.writeBuffer(payload);

    var startOffset = 3;
    if (binaryReader._readIndex = 0, binaryReader.readUint16() == 0x5741) startOffset = 0x7; // chat
    if (binaryReader._readIndex = 0xB, binaryReader.readUint16() == 0x5741) startOffset = 0x12; // chat?ED={routingToken}
    if (binaryReader._readIndex = 0xD, binaryReader.readUint16() == 0x5741) startOffset = 0x14; // chat?ED={routingToken} version 2

    if (startOffset > 3) MultiDevice.numPacketsSinceHandshake = 0; // client hello
    if (++MultiDevice.numPacketsSinceHandshake > 3) return false;

    var handshakeMessage = {};
    var looksLikeHandshakePacket = false;
    var binary = payload.slice(startOffset, payload.length);
    try
    {
        handshakeMessage = HandshakeMessage.read(new Pbf(binary));
    }
    catch
    {
        looksLikeHandshakePacket = false;
    }

    looksLikeHandshakePacket = handshakeMessage.clientHello || handshakeMessage.serverHello || handshakeMessage.clientFinish;

    if (window.WAdebugMode)
    {
        if (handshakeMessage.clientHello) console.log("WAIncognito: client hello", handshakeMessage.clientHello);
        if (handshakeMessage.serverHello) console.log("WAIncognito: server hello", handshakeMessage.serverHello);
        if (handshakeMessage.clientFinish) console.log("WAIncognito: client finish", handshakeMessage.clientFinish);
    }

    if (handshakeMessage.serverHello)
    {
        // TODO: what happens if mutliple WS connections are queued to start, then one of them completes, then another one starts, but then gets canceled?
        //       there is openWebSocketsConcurrently
        // we back up our keys, in case we'll discover we should try to use them again
        if (MultiDevice.readKey != null)
        {
            MultiDevice.prevReadKey = MultiDevice.readKey;
            MultiDevice.prevWriteKey = MultiDevice.writeKey;
        }

        // reset the counters on a new connection to avoid weird stuff
        MultiDevice.readKey = null;
        MultiDevice.writeKey = null;
    }

    return looksLikeHandshakePacket;
};

MultiDevice.waitForNoiseKeyIfNeeded = async function(looksLikeHandshakePacket)
{
    if (!looksLikeHandshakePacket && MultiDevice.readKey == null)
    {
        console.log("WAIncognito: Waiting for the noise key to arrive");
        //debugger;
        await sleep(2000);

        if (MultiDevice.readKey == null)
        {
            console.warn("Warning: The Noise key did not arrive despite waiting. Interception might not work.");
            console.warn("window.crypto.subtle.importKey:")
            console.warn(window.crypto.subtle.importKey);
            WAdebugMode = true;

            console.warn("WAIcognito: Trying to use previous keys");
            MultiDevice.readKey = MultiDevice.prevReadKey;
            MultiDevice.writeKey = MultiDevice.prevWriteKey;
        }
    }
}

MultiDevice.counterToIV = function(counter)
{
    const buffer = new ArrayBuffer(12);
    new DataView(buffer).setUint32(8, counter);
    return new Uint8Array(buffer);
};

function toArrayBuffer(array)
{
    return array.buffer.slice(array.byteOffset, array.byteLength + array.byteOffset);
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// https://medium.com/@karenmarkosyan/how-to-manage-promises-into-dynamic-queue-with-vanilla-javascript-9d0d1f8d4df5
class PromiseQueue {
    constructor()
    {
        this.queue = [];
        this.pendingPromise = false;
    }

    enqueue(promise, argument) {
      return new Promise((resolve, reject) => {
          this.queue.push({
              promise,
              argument,
              resolve,
              reject,
          });
          this.dequeue();
      });
    }
  
  dequeue() {
      if (this.workingOnPromise) {
        return false;
      }
      const item = this.queue.shift();
      if (!item) {
        return false;
      }
      try {
        this.workingOnPromise = true;
        item.promise(item.argument)
          .then((value) => {
            this.workingOnPromise = false;
            item.resolve(value);
            this.dequeue();
          })
          .catch(err => {
            this.workingOnPromise = false;
            item.reject(err);
            this.dequeue();
          })
      } catch (err) {
        this.workingOnPromise = false;
        item.reject(err);
        this.dequeue();
      }
      return true;
    }
}


MultiDevice.initialize();