// openDatabaseHealing({ indexedDB, name, upgrade, isHealthy, onOpen, onClose, log })
//   1. Opens `name` WITHOUT a version, so any existing version works (2, 3 with or without the stores, higher).
//      A database that does not exist yet is created at v1 and `upgrade(db, txn, 0)` builds the whole schema.
//   2. If `isHealthy(db)` is false (a store is missing), closes and reopens at db.version + 1 and runs
//      `upgrade(db, txn, oldVersion)`. `upgrade` must create only what is missing (guard with contains()).
//   3. Installs `onversionchange` (close, so another tab or an old connection never blocks an upgrade)
//      and re-opens afterwards (unless `reopenOnVersionChange: false`, for lazy openers). `onOpen(db)` is called for every usable connection, `onClose(db)` when it is released.
// Resolves with the open connection, rejects when the open fails.
function openDatabaseHealing(options)
{
    var idb = options.indexedDB;
    var log = options.log || function() {};
    var healAttempts = 0;

    function request(version)
    {
        return new Promise(function(resolve, reject)
        {
            var req = version == null ? idb.open(options.name) : idb.open(options.name, version);
            req.onupgradeneeded = function(event)
            {
                options.upgrade(req.result, req.transaction, event.oldVersion || 0);
            };
            req.onblocked = function()
            {
                // Another connection still holds an older version. It will get versionchange and close;
                // this request then continues by itself.
                log("WhatsIncognito: database '" + options.name + "' upgrade is waiting for other connections to close");
            };
            req.onerror = function() { reject(req.error); };
            req.onsuccess = function() { resolve(req.result); };
        });
    }

    function attach(db)
    {
        db.onversionchange = function()
        {
            try { db.close(); } catch (e) {}
            if (options.onClose) options.onClose(db);
            // Re-open once whoever is upgrading is done. Errors are not fatal: the next page load opens it again.
            if (options.reopenOnVersionChange !== false)
            {
                openDatabaseHealing(options).catch(function(e) { log("WhatsIncognito: reopening '" + options.name + "' failed", e); });
            }
        };
        db.onclose = function() { if (options.onClose) options.onClose(db); };
        if (options.onOpen) options.onOpen(db);
        return db;
    }

    return request(null).then(function(db)
    {
        var healthy = true;
        try { healthy = options.isHealthy(db); } catch (e) { healthy = false; }
        if (healthy || healAttempts++ > 0)
        {
            return attach(db);
        }
        var nextVersion = db.version + 1;
        db.close();
        log("WhatsIncognito: healing database '" + options.name + "' (v" + db.version + " -> v" + nextVersion + ")");
        return request(nextVersion).then(attach);
    });
}


function upgradeDeletedMsgsDB(db, txn, oldVersion)
{
    if (!db.objectStoreNames.contains('msgs'))
    {
        var store = db.createObjectStore('msgs', { keyPath: 'id' });
        console.log('WhatsIncognito: Deleted messages database generated');
        store.createIndex("originalID_index", "originalID");
    }
    else if (oldVersion < 2 && txn && !txn.objectStore("msgs").indexNames.contains("originalID_index"))
    {
        txn.objectStore("msgs").createIndex("originalID_index", "originalID");
    }

    if (!db.objectStoreNames.contains("edits"))
    {
        var edits = db.createObjectStore('edits', { keyPath: 'id' });
        edits.createIndex("targetId_index", "targetId");
    }
    if (!db.objectStoreNames.contains("ephemeral"))
    {
        var ephemeral = db.createObjectStore('ephemeral', { keyPath: 'id' });
        ephemeral.createIndex("chatJid_index", "chatJid");
    }
}

function isDeletedMsgsDBHealthy(db)
{
    return db.objectStoreNames.contains("msgs") && db.objectStoreNames.contains("edits") && db.objectStoreNames.contains("ephemeral");
}


const messageArchives = new Map();

function openMessageArchive(name)
{
    if (messageArchives.has(name)) return messageArchives.get(name);
    const release = () => messageArchives.delete(name);
    const connection = name === "deletedMsgs"
        ? openDatabaseHealing({ indexedDB, name, upgrade: upgradeDeletedMsgsDB, isHealthy: isDeletedMsgsDBHealthy,
            reopenOnVersionChange: false, onClose: release, log: console.warn })
        : new Promise((resolve, reject) =>
        {
            const request = indexedDB.open("viewOnce", 2);
            request.onupgradeneeded = () =>
            {
                const store = request.result.objectStoreNames.contains("msgs")
                    ? request.transaction.objectStore("msgs")
                    : request.result.createObjectStore("msgs", { keyPath: "id" });
                if (!store.indexNames.contains("id_index")) store.createIndex("id_index", "id");
            };
            request.onblocked = () => console.warn("WAIncognito: Waiting for view-once archive upgrade");
            request.onerror = () => reject(request.error);
            request.onsuccess = () =>
            {
                const db = request.result;
                db.onclose = release;
                db.onversionchange = () => { db.close(); release(); };
                resolve(db);
            };
        });
    connection.catch(release);
    messageArchives.set(name, connection);
    return connection;
}
