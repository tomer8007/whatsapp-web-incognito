// wsHook - WebSocket Interception
// based on https://github.com/skepticfx/wshook

(function() 
{
	const hookKey = Symbol.for("WAIncognito.wsHook");
	const _WS = window.WebSocket;
	const installedHook = _WS[hookKey];
	if (installedHook)
	{
		// Recover the shared reference if the wrapper survived but the page global did not.
		window.wsHook = installedHook;
		return;
	}

	const wsHook = {};
	var before = wsHook.before = function(data, url) 
	{
		return data;
	};
	var after = wsHook.after = function(e, url) 
	{
		return e;
	};
	wsHook.resetHooks = function() 
	{
		wsHook.before = before;
		wsHook.after = after;
	}

	// hook it
	const hookedWebSocket = function(url, protocols)
	{
		var WSObject;
		this.url = url;
		this.protocols = protocols;
		if (!this.protocols)
		WSObject = new _WS(url);
		else
		WSObject = new _WS(url, protocols);

		var _send = WSObject.send;
		wsHook._send = WSObject.send = function(data)
		{
			if (wsHook.before === before) return _send.call(WSObject, data);
			wsHook.before(data, WSObject.url).then(function(newData)
			{
				if (newData != null) _send.call(WSObject, newData);
			}, function(error)
			{
				console.error(error);
				_send.call(WSObject, data);
			}).catch(console.error);
		}

		// Events needs to be proxied and bubbled down.
		var onmessageFunction;
		WSObject.__defineSetter__('onmessage', function(func) 
		{
			onmessageFunction = wsHook.onMessage = func;
		});
		WSObject.addEventListener('message', function(event) 
		{
			if (!onmessageFunction)
			{
				console.log("warning: no onmessageFunction");
				return;
			}
		
			if (wsHook.after === after) return onmessageFunction.call(WSObject, event);
			wsHook.after(new MutableMessageEvent(event), this.url).then(function(modifiedEvent)
			{
				if (modifiedEvent != null) onmessageFunction.call(WSObject, modifiedEvent);
			}, function(error)
			{
				console.error(error);
				onmessageFunction.call(WSObject, event);
			}).catch(console.error);
		});

		return WSObject;
	};
	// Preserve the native WebSocket interface for callers and readyState checks.
	hookedWebSocket.prototype = _WS.prototype;
	hookedWebSocket.CONNECTING = _WS.CONNECTING;
	hookedWebSocket.OPEN = _WS.OPEN;
	hookedWebSocket.CLOSING = _WS.CLOSING;
	hookedWebSocket.CLOSED = _WS.CLOSED;
	Object.defineProperty(hookedWebSocket, hookKey, { value: wsHook });
	window.WebSocket = hookedWebSocket;
	window.wsHook = wsHook;

	// Copy the fields so interception can change the message data.
	function MutableMessageEvent(o)
	{
		this.bubbles = o.bubbles || false;
		this.cancelBubble = o.cancelBubble || false;
		this.cancelable = o.cancelable || false;
		this.currentTarget = o.currentTarget || null;
		this.data = o.data || null;
		this.defaultPrevented = o.defaultPrevented || false;
		this.eventPhase = o.eventPhase || 0;
		this.lastEventId = o.lastEventId || "";
		this.origin = o.origin || "";
		this.path = o.path || new Array(0);
		this.ports = o.parts || new Array(0);
		this.returnValue = o.returnValue || true;
		this.source = o.source || null;
		this.srcElement = o.srcElement || null;
		this.target = o.target || null;
		this.timeStamp = o.timeStamp || null;
		this.type = o.type || "message";
		this.__proto__ = o.__proto__ || MessageEvent.__proto__;
	}
})();
