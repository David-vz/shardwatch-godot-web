// Keeps the game's shaders from freezing the page.
// Left alone, the engine builds every variant of every material the moment it first meets it and waits for each one
// in turn: some 450 programs for the first look at the board, a third of which are ever drawn with. On a first visit
// that was half a minute of dead page. So tools/web/shaders.mjs plays the game at build time and notes every program:
// its sources, what the engine asks about it (uniforms and blocks), and whether anything was drawn with it.
// From that list (index.shaders) this
//  - starts the programs that will be drawn with while the game downloads and the title and film play; a browser
//    builds many at once on threads of its own as long as nobody asks for a result too early;
//  - answers the engine's questions about a listed program from the notes, and only fetches the real one when
//    something is drawn with it. Until then its uniforms are kept here;
//  - tells the game how much is still being built (left), so that it can wait instead of the page.
// A program that is not listed, or a browser that lacks something, takes the engine's own path.
window.SwShaders = (function () {
	const stats = { listed: 0, wanted: 0, started: 0, built: 0, used: 0, late: 0, unlisted: 0 };
	const IN_FLIGHT = Math.max(4, Math.min(16, navigator.hardwareConcurrency || 4));
	const AHEAD = 90;    // most to leave with the browser when the engine blocks this thread to start up
	let left = () => 0, share = () => 1;

	// 2 x 32 bits over the text
	function hash(t) {
		let a = 0xdeadbeef, b = 0x41c6ce57;
		for (let i = 0; i < t.length; i++) {
			const c = t.charCodeAt(i);
			a = Math.imul(a ^ c, 2654435761);
			b = Math.imul(b ^ c, 1597334677);
		}
		return (a >>> 0).toString(36) + '.' + (b >>> 0).toString(36) + '.' + t.length;
	}

	function start(canvas, list) {
		// asking again for a canvas's context gives the same one, so the engine will find this one
		const gl = canvas.getContext('webgl2', list.context);
		if (!gl || gl.isContextLost()) return;
		const G = {};   // the context's own functions
		for (const name in gl) if (typeof gl[name] === 'function') G[name] = gl[name].bind(gl);
		const parallel = gl.getExtension('KHR_parallel_shader_compile');
		const COMPILED = gl.COMPILE_STATUS, LINKED = gl.LINK_STATUS, UNIFORMS = gl.ACTIVE_UNIFORMS, VERTEX = gl.VERTEX_SHADER;

		// a phone has little memory to spare: there, what the shop, the arcade and later lands need waits until then
		const small = matchMedia('(pointer: coarse)').matches;
		const wanted = [];
		list.programs.forEach((p, i) => { if (p.d && (i < list.core || !small)) wanted.push(i); });
		const core = wanted.filter((i) => i < list.core).length;
		stats.listed = list.programs.length;
		stats.wanted = wanted.length;

		const source = (i) => {
			const runs = list.shaders[i], out = [];
			for (let k = 0; k < runs.length; k += 2) for (let n = 0; n < runs[k + 1]; n++) out.push(list.lines[runs[k] + n]);
			return out.join('\n');
		};
		function build(vertex, fragment, feedback) {
			const p = G.createProgram();
			for (const [type, text] of [[VERTEX, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
				const s = G.createShader(type);
				G.shaderSource(s, text);
				G.compileShader(s);
				G.attachShader(p, s);
				G.deleteShader(s);   // goes with the program
			}
			if (feedback) G.transformFeedbackVaryings(p, ...feedback);
			G.linkProgram(p);
			return p;
		}

		const names = [];          // index of a source -> its hash
		const known = new Map();   // hash -> index of the source
		const by = new Map();      // both hashes -> the notes on that program
		const pool = new Map();    // the same -> programs built ahead, each handed out once
		const keyOf = (v, f, t) => v + ' ' + f + (t ? ' ' + t[1] + t[0] : '');
		const flying = new Set();
		let next = 0, hashed = 0, coreDone = 0;

		// hashing 50 MB of text takes a while: bit by bit, before anything asks
		function index(until) {
			while (hashed < list.programs.length && performance.now() < until) {
				const p = list.programs[hashed++];
				for (const i of [p.v, p.f]) if (!names[i]) { names[i] = hash(source(i)); known.set(names[i], i); }
				by.set(keyOf(names[p.v], names[p.f], p.t), p);
			}
		}
		function launch() {
			const at = next++, p = list.programs[wanted[at]];
			for (const i of [p.v, p.f]) if (!names[i]) { names[i] = hash(source(i)); known.set(names[i], i); }
			const key = keyOf(names[p.v], names[p.f], p.t);
			const q = build(source(p.v), source(p.f), p.t);
			if (!pool.has(key)) pool.set(key, []);
			pool.get(key).push(q);
			q.swCore = at < core;
			flying.add(q);
			stats.started++;
		}
		function land() {
			for (const q of flying) {
				if (parallel && !G.getProgramParameter(q, parallel.COMPLETION_STATUS_KHR)) continue;
				flying.delete(q);
				stats.built++;
				if (q.swCore) coreDone++;
			}
		}
		function pump() {
			if (G.isContextLost()) return;
			land();
			const until = performance.now() + 6;
			while (next < wanted.length && flying.size < IN_FLIGHT && performance.now() < until) launch();
			G.flush();
			if (next >= wanted.length || flying.size >= IN_FLIGHT) index(until);
			if (next < wanted.length || flying.size > 0 || hashed < list.programs.length) setTimeout(pump, 8);
		}
		left = () => { if (G.isContextLost()) return 0; land(); return core - coreDone; };
		share = () => (core ? coreDone / core : 1);

		// ---------- what the engine sees
		// a listed program `p` stands for itself with p.sw = {note, key, bind, set, q}; q is the real one, once drawn with
		const text = new WeakMap(), kind = new WeakMap(), named = new WeakMap(), parts = new WeakMap();
		let current = null;        // the listed program in use whose real one has not been fetched yet
		const own = (name, fn) => { gl[name] = fn; };

		function real(p) {
			const s = p.sw;
			if (s.q) return s.q;
			const ready = pool.get(s.key);
			s.q = ready && ready.pop();
			if (s.q) {
				stats.used++;
			} else {
				s.q = build(source(s.note.v), source(s.note.f), s.note.t);
				stats.late++;
			}
			if (!G.getProgramParameter(s.q, LINKED)) console.error('shaders: a listed program does not link: ' + G.getProgramInfoLog(s.q));
			G.useProgram(s.q);
			for (const [name, slot] of s.bind) {
				const i = G.getUniformBlockIndex(s.q, name);
				if (i !== 0xffffffff) G.uniformBlockBinding(s.q, i, slot);
			}
			for (const loc of s.locs.values()) loc.real = G.getUniformLocation(s.q, loc.name);
			for (const [loc, call] of s.set) G[call[0]](loc.real, ...call[1]);
			s.set = s.bind = null;
			return s.q;
		}
		/// something is about to be drawn, or asked that the notes do not answer
		function fetch_() {
			const p = current;
			current = null;
			G.useProgram(real(p));
		}

		own('createShader', (k) => { const s = G.createShader(k); if (s) kind.set(s, k); return s; });
		own('shaderSource', (s, t) => { text.set(s, t); });
		own('compileShader', (s) => {
			const t = text.get(s);
			index(Infinity);
			const h = hash(t);
			if (known.has(h)) { named.set(s, h); return; }
			G.shaderSource(s, t);
			G.compileShader(s);
		});
		own('getShaderParameter', (s, q) => (named.has(s) && q === COMPILED ? true : G.getShaderParameter(s, q)));
		own('getShaderInfoLog', (s) => (named.has(s) ? '' : G.getShaderInfoLog(s)));
		own('attachShader', (p, s) => { if (!parts.has(p)) parts.set(p, []); parts.get(p).push(s); });
		own('detachShader', (p, s) => { if (!p.sw) G.detachShader(p, s); });
		own('transformFeedbackVaryings', (p, v, m) => { p.swFeedback = [[...v], m]; });
		own('linkProgram', (p) => {
			const shaders = parts.get(p) || [];
			parts.delete(p);
			const v = shaders.find((s) => kind.get(s) === VERTEX), f = shaders.find((s) => s !== v);
			if (shaders.length === 2 && named.has(v) && named.has(f)) {
				const key = keyOf(named.get(v), named.get(f), p.swFeedback), note = by.get(key);
				if (note) {
					p.sw = { note, key, face: list.faces[note.r], bind: new Map(), set: new Map(), locs: new Map(), q: null };
					return;
				}
			}
			stats.unlisted++;
			if (window.swUnlisted) window.swUnlisted(shaders.map((s) => text.get(s)));
			for (const s of shaders) {
				if (named.has(s)) {
					named.delete(s);
					G.shaderSource(s, text.get(s));
					G.compileShader(s);
				}
				G.attachShader(p, s);
			}
			if (p.swFeedback) G.transformFeedbackVaryings(p, ...p.swFeedback);
			G.linkProgram(p);
		});
		own('deleteProgram', (p) => {
			if (p && p.sw && p.sw.q) G.deleteProgram(p.sw.q);
			if (p === current) current = null;
			G.deleteProgram(p);
		});
		own('getProgramParameter', (p, q) => {
			if (!p.sw) return G.getProgramParameter(p, q);
			if (q === LINKED) return true;
			if (q === UNIFORMS) return p.sw.face.u.length;
			return G.getProgramParameter(real(p), q);
		});
		own('getActiveUniform', (p, i) => {
			if (!p.sw) return G.getActiveUniform(p, i);
			const u = p.sw.face.u[i];
			return u ? { name: u[0], size: u[1], type: u[2] } : null;
		});
		own('getUniformLocation', (p, name) => {
			const s = p.sw;
			if (!s) return G.getUniformLocation(p, name);
			if (s.locs.has(name)) return s.locs.get(name);
			const plain = name.replace(/\[\d+\]$/, '');
			const u = s.face.u.find((q) => q[3] && q[0].replace(/\[0\]$/, '') === plain);
			if (!u) return null;
			const loc = { swLocation: true, name, real: s.q ? G.getUniformLocation(s.q, name) : null };
			s.locs.set(name, loc);
			return loc;
		});
		own('getUniformBlockIndex', (p, name) => {
			if (!p.sw) return G.getUniformBlockIndex(p, name);
			const i = p.sw.face.b.indexOf(name);
			return i < 0 ? 0xffffffff : i;
		});
		own('uniformBlockBinding', (p, i, slot) => {
			if (!p.sw) { G.uniformBlockBinding(p, i, slot); return; }
			const name = p.sw.face.b[i];
			if (!p.sw.q) p.sw.bind.set(name, slot);
			else G.uniformBlockBinding(p.sw.q, G.getUniformBlockIndex(p.sw.q, name), slot);
		});
		own('useProgram', (p) => {
			if (p && p.sw) {
				if (!p.sw.q) { current = p; return; }
				p = p.sw.q;
			}
			current = null;
			G.useProgram(p);
		});
		for (const name of Object.keys(G)) {
			if (/^uniform(Matrix)?\d/.test(name)) {
				const f = G[name];
				own(name, (loc, ...args) => {
					if (current) {
						if (!loc) return;
						// the engine passes a window onto its memory, which will have changed by then
						const at = /Matrix/.test(name) ? 1 : 0;
						if (ArrayBuffer.isView(args[at])) {
							const [data, from = 0, count] = args.slice(at);
							args = [...args.slice(0, at), data.slice(from, count ? from + count : undefined)];
						}
						current.sw.set.set(loc, [name, args]);
						return;
					}
					f(loc && loc.swLocation ? loc.real : loc, ...args);
				});
			} else if (/^draw(Arrays|Elements|RangeElements)|^beginTransformFeedback$/.test(name)) {
				const f = G[name];
				own(name, (a, b, c, d, e, g) => {
					if (current) fetch_();
					f(a, b, c, d, e, g);
				});
			}
		}
		for (const name of ['validateProgram', 'getProgramInfoLog', 'getUniformIndices', 'getActiveUniforms', 'getActiveUniformBlockParameter',
			'getActiveUniformBlockName', 'getAttribLocation', 'getActiveAttrib', 'getTransformFeedbackVarying', 'getFragDataLocation', 'getAttachedShaders'])
			own(name, (p, ...rest) => {
				if (!p.sw) return G[name](p, ...rest);
				if (name === 'getProgramInfoLog') return '';
				const was = G.getParameter(gl.CURRENT_PROGRAM), q = real(p);
				G.useProgram(was);
				if (p === current) { current = null; G.useProgram(q); }
				return G[name](q, ...rest);
			});

		// the engine is about to block this thread for some seconds: leave the browser enough to do
		const ask = canvas.getContext;
		canvas.getContext = function (...args) {
			canvas.getContext = ask;
			while (next < wanted.length && flying.size < AHEAD && !G.isContextLost()) launch();
			G.flush();
			index(Infinity);
			return ask.apply(canvas, args);
		};
		pump();
	}

	// resolves when the list is under way; a failure only means the slow path
	function load(canvas, url) {
		if (!('DecompressionStream' in window)) return Promise.resolve();
		return fetch(url).then((r) => {
			if (!r.ok) throw new Error(url + ': ' + r.status);
			return new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).json();
		}).then((list) => start(canvas, list)).catch((err) => console.warn('shaders: ' + err));
	}
	return { load, stats, left: () => left(), share: () => share() };
}());
