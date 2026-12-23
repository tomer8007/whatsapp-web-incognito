//
// Adds download controls and the "Deleted by sender" label to the active status viewer.
// "Download all" loads status_bulk.js in the page world and saves the files it hands back.
//

Diagnostics.register("status", "hook", "download-all-button", function() { return document.getElementsByClassName("download-all-button-incognito").length; });
Diagnostics.register("status", "selector", "status-viewer", function() { return document.querySelectorAll("[data-animate-status-viewer]").length; });

//
// The page sends one temporary Blob URL at a time.
var statusBulkBusy = false;

function setDownloadAllLabel(text)
{
    var button = document.getElementById("incognito-download-all");
    if (button) button.textContent = text;
}

function ensureDownloadAllButton()
{
    if (document.getElementById("incognito-download-all")) return;
    var button = document.createElement("button");
    button.id = "incognito-download-all";
    button.className = "download-all-button-incognito";
    button.textContent = t("status.downloadAll");
    button.title = t("status.downloadAllHint");
    button.addEventListener("click", async function()
    {
        if (statusBulkBusy) return;
        statusBulkBusy = true;
        setDownloadAllLabel(t("status.working"));
        try
        {
            await loadPageFeature("status_bulk");
            if (!button.isConnected || !allowStatusDownload) { statusBulkBusy = false; return; }
            document.dispatchEvent(new CustomEvent("getStatusMediaForContact", { detail: JSON.stringify({}) }));
        }
        catch (error)
        {
            statusBulkBusy = false;
            setDownloadAllLabel(t("status.failedWith", { error: userErrorText("status-download-failed") }));
            console.warn("WAIncognito: Could not start bulk download", error);
        }
    });
    document.body.appendChild(button);
}

function removeDownloadAllButton()
{
    var button = document.getElementById("incognito-download-all");
    if (button) button.remove();
}

document.addEventListener("onStatusMediaItem", function(event)
{
    if (!statusBulkBusy) return;
    const item = JSON.parse(event.detail);
    if (typeof item.url !== "string" || !item.url.startsWith("blob:" + location.origin + "/")) return;
    const anchor = document.createElement("a");
    anchor.href = item.url;
    anchor.download = item.name;
    document.body.appendChild(anchor);
    try
    {
        anchor.click();
        event.preventDefault();
        setDownloadAllLabel(t("status.progress", { index: item.index, total: item.total }));
    }
    finally { anchor.remove(); }
});

document.addEventListener("onStatusMediaDone", function(e)
{
    var result = JSON.parse(e.detail);
    if (result.error) setDownloadAllLabel(t("status.failedWith", { error: userErrorText(result.error) }));
    else if (result.total == 0) setDownloadAllLabel(t("status.noMedia"));
    else if (result.failed > 0) setDownloadAllLabel(t("status.someFailed", { n: result.failed }));
    else setDownloadAllLabel(t("status.done", { n: result.total }));

    statusBulkBusy = false;
    setTimeout(function() { if (!statusBulkBusy) setDownloadAllLabel(t("status.downloadAll")); }, 4000);
});

// A body observer discovers the viewer. Only the viewer needs media and src observation.
const statusImageViewer = "[data-animate-status-viewer]";
const statusVideoViewer = '[data-testid="status-video"]';
const statusViewerSelector = statusImageViewer + ", " + statusVideoViewer;
const statusFileExtensions = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/avif": "avif",
    "image/heic": "heic",
    "image/heif": "heif",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
    "video/3gpp": "3gp",
};
let statusViewers = [];
let statusControl;
let statusSource;
let statusDeletionBadge;
let allowStatusDownload = true;
let markDeletedStatuses = false;
let saveDeletedStatus = false;
let saveDeletedMsgs = false;
let checkedStatusId;

let statusUpdateFrame = null;
const statusMediaObserver = new MutationObserver(scheduleStatusUpdate);
const statusViewerObserver = new MutationObserver(findStatusViewer);

function scheduleStatusUpdate()
{
    if (statusUpdateFrame !== null) return;
    statusUpdateFrame = requestAnimationFrame(() =>
    {
        statusUpdateFrame = null;
        updateStatusDownload();
    });
}

function stopWatchingStatusMedia()
{
    if (statusUpdateFrame !== null) cancelAnimationFrame(statusUpdateFrame);
    statusUpdateFrame = null;
    statusMediaObserver.disconnect();
    for (const viewer of statusViewers)
    {
        viewer.removeEventListener("load", scheduleStatusUpdate, true);
        viewer.removeEventListener("loadedmetadata", scheduleStatusUpdate, true);
    }
}

function findStatusViewer(mutations)
{
    if (mutations && statusViewers.every(viewer => viewer.isConnected && viewer.matches(statusViewerSelector)))
    {
        const added = mutations.some(record =>
        {
            if (record.type === "attributes") return record.target.matches(statusViewerSelector);
            if (!record.addedNodes.length || record.target.closest?.('[data-testid="conversation-panel-messages"]')) return false;
            for (const node of record.addedNodes)
                if (node.nodeType === 1 && (node.matches(statusViewerSelector) || (node.childElementCount && node.querySelector(statusViewerSelector)))) return true;
            return false;
        });
        if (!added) return;
    }

    const viewers = Array.from(document.querySelectorAll(statusViewerSelector))
        .filter(viewer => !viewer.parentElement?.closest(statusViewerSelector));
    if (viewers.length === statusViewers.length && viewers.every((viewer, index) => viewer === statusViewers[index]))
        return;
    stopWatchingStatusMedia();
    statusViewers = viewers;
    for (const viewer of statusViewers)
    {
        statusMediaObserver.observe(viewer, { childList: true, characterData: true, subtree: true, attributeFilter: ["src", "data-testid", "data-animate-status-viewer"] });
        viewer.addEventListener("load", scheduleStatusUpdate, true);
        viewer.addEventListener("loadedmetadata", scheduleStatusUpdate, true);
    }
    updateStatusDownload();
}

function readStatusViewerInfo(node)
{
    if (!node) return null;
    let info = null;
    const receive = event =>
    {
        try { info = JSON.parse(event.detail); }
        catch { info = null; }
    };
    document.addEventListener("onStatusViewerInfo", receive);
    try
    {
        node.dispatchEvent(new CustomEvent("getStatusViewerInfo", { bubbles: true }));
    }
    finally
    {
        document.removeEventListener("onStatusViewerInfo", receive);
    }
    return info;
}

function statusFilename(info, viewer, media)
{
    const scope = viewer.closest('[role="dialog"]') ?? viewer.parentElement ?? viewer;
    const header = scope.querySelector('[data-testid*="contact-name"]') ?? scope.querySelector("header span[title], header div[title]");
    const name = (typeof info?.name === "string" && info.name.trim()) || header?.getAttribute("title") || header?.textContent || "";
    const safeName = name.trim().replace(/[\s<>:"/\\|?*\[\]\u0000-\u001f\u007f]+/g, "_").slice(0, 80).replace(/^[._]+|[._]+$/g, "");
    let filename = safeName || "status";
    const date = Number.isFinite(info?.timestamp) && info.timestamp > 0 ? new Date(info.timestamp * 1000) : null;
    if (date && Number.isFinite(date.getTime()))
    {
        const pad = value => String(value).padStart(2, "0");
        // Colons are reserved in Windows filenames.
        const day = date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate());
        const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join("-");
        filename += "_" + day + "-" + time;
    }

    const mimeType = typeof info?.mimeType === "string" ? info.mimeType : media?.querySelector("source[type]")?.type;
    const format = mimeType?.split(";")[0].trim().toLowerCase();
    return Object.hasOwn(statusFileExtensions, format) ? filename + "." + statusFileExtensions[format] : filename;
}

function showStatusDeletionBadge(deleted)
{
    if (deleted && !statusDeletionBadge)
    {
        statusDeletionBadge = document.createElement("div");
        statusDeletionBadge.className = "incognito-status-deleted-label";
        statusDeletionBadge.setAttribute("role", "status");
        statusDeletionBadge.textContent = t("status.deletedBySender");
        document.body.appendChild(statusDeletionBadge);
    }
    else if (!deleted && statusDeletionBadge)
    {
        statusDeletionBadge.remove();
        statusDeletionBadge = null;
    }
}

async function checkArchivedStatus(id)
{
    try
    {
        const db = await openMessageArchive("deletedMsgs");
        if (id !== checkedStatusId) return;
        const request = db.transaction("msgs", "readonly").objectStore("msgs").getKey(id);
        request.onsuccess = () =>
        {
            if (id === checkedStatusId && request.result != null) showStatusDeletionBadge(true);
        };
        request.onerror = () => console.warn("WAIncognito: Could not check archived status", request.error);
    }
    catch (error) { console.warn("WAIncognito: Could not check archived status", error); }
}

function updateStatusDownload()
{
    let source;
    let selectedViewer = statusViewers.find(viewer => viewer.isConnected);
    let selectedMedia;
    let largest = 0;
    for (const viewer of statusViewers)
    {
        if (!viewer.isConnected) continue;
        const mediaNodes = viewer.matches("video") ? [viewer] : viewer.querySelectorAll("img[src], video");
        for (const media of mediaNodes)
        {
            const isImage = media.tagName === "IMG";
            if (isImage && !media.closest(statusImageViewer)) continue;
            const url = media.src || media.currentSrc || media.querySelector("source[src]")?.src;
            if (!url) continue;

            // shortcut: use rendered size to exclude avatars until WhatsApp exposes a stable status image selector.
            if (isImage && Math.max(media.clientWidth, media.clientHeight) < 128) continue;
            const area = Math.max(1, media.clientWidth * media.clientHeight);
            if (area < largest) continue;
            largest = area;
            source = url;
            selectedViewer = viewer;
            selectedMedia = media;
        }
    }

    const activeNode = selectedMedia ?? selectedViewer;
    const info = markDeletedStatuses ? readStatusViewerInfo(activeNode) : null;
    if (info?.deleted || checkedStatusId !== info?.id)
    {
        checkedStatusId = info?.id;
        showStatusDeletionBadge(info?.deleted === true);
        if (checkedStatusId && !info.deleted)
        {
            checkArchivedStatus(checkedStatusId);
        }
    }

    if (allowStatusDownload && selectedViewer) ensureDownloadAllButton();
    else removeDownloadAllButton();

    if (!allowStatusDownload || (!source?.startsWith("blob:") && !source?.startsWith("https://web.whatsapp.com/stream/video")))
        source = undefined;

    if (source === statusSource && statusControl?.isConnected) return;
    statusControl?.remove();
    statusControl = null;
    statusSource = source;
    if (!source) return;

    if (source.startsWith("blob:"))
    {
        statusControl = document.createElement("a");
        statusControl.href = source;
        statusControl.title = t("status.download");
        statusControl.download = statusFilename(info ?? readStatusViewerInfo(activeNode), selectedViewer, selectedMedia);
        statusControl.addEventListener("click", function ()
        {
            this.download = statusFilename(readStatusViewerInfo(activeNode), selectedViewer, selectedMedia);
        });
        statusControl.setAttribute("aria-label", statusControl.title);
        const icon = document.createElement("img");
        icon.src = extensionUrl("images/download.svg");
        icon.alt = "";
        statusControl.appendChild(icon);
    }
    else
    {
        statusControl = document.createElement("div");
        statusControl.id = "status-download-fail-button";
        statusControl.textContent = t("status.reopen");
    }
    statusControl.className = "download-button-incognito";
    document.body.appendChild(statusControl);
}

function startStatusDownload()
{
    statusViewerObserver.observe(document.body, { childList: true, subtree: true, attributeFilter: ["data-testid", "data-animate-status-viewer"] });
    findStatusViewer();
}

startStatusDownload();
document.addEventListener("onStatusDeletionBlocked", function ()
{
    if (markDeletedStatuses && statusViewers.length) updateStatusDownload();
});

document.addEventListener("onOptionsUpdate", function (event)
{
    const options = JSON.parse(event.detail);
    const download = options?.allowStatusDownload ?? allowStatusDownload;
    saveDeletedMsgs = options?.saveDeletedMsgs ?? saveDeletedMsgs;
    saveDeletedStatus = options?.saveDeletedStatus ?? saveDeletedStatus;
    const markDeleted = saveDeletedMsgs || saveDeletedStatus;

    // Skip updating the viewer when its download and deleted-label settings stay the same.
    if (download === allowStatusDownload && markDeleted === markDeletedStatuses) return;

    const wasWatching = allowStatusDownload || markDeletedStatuses;
    allowStatusDownload = download === true;
    markDeletedStatuses = markDeleted === true;
    if (!wasWatching && (allowStatusDownload || markDeletedStatuses))
    {
        startStatusDownload();
        return;
    }
    if (!allowStatusDownload && !markDeletedStatuses)
    {
        statusViewerObserver.disconnect();
        stopWatchingStatusMedia();
        statusViewers = [];
    }
    updateStatusDownload();
});
