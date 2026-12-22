/**
 * Session-event folding for notification decisions.
 *
 * Pure observer: the tracker never returns a decision to the Host, so approval
 * and question waterfalls continue untouched. All state is derived from the
 * durable session log (`session/event`) plus the request payloads.
 */

const APPROVAL_FALLBACK_MS = 2000;

/** True for a live child session spawned by a subagent/world tool. */
export function isSubagentSession(session) {
	const header = session === null || session === undefined ? undefined : session.header;
	if (header === null || header === undefined) return false;
	if (header.origin === 'subagent') return true;
	return typeof header.parentSession === 'string' && header.parentSession.length > 0;
}

/** Extract plain text blocks from an assistant message. */
export function textOfMessage(message) {
	if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return '';
	const parts = [];
	for (const block of message.content) {
		if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
			parts.push(block.text);
		}
	}
	return parts.join('\n').trim();
}

function newState() {
	return {
		lastAssistantText: '',
		lastUsage: undefined,
		turnStartMs: 0,
		askedInTurn: false,
		currentTurn: null,
		currentStepKey: null,
		approvalNotifiedKey: null,
		lastApprovalToastAt: 0
	};
}

export class SessionTracker {
	/** @param config normalized config; @param emit receives `{ title, body, skipIfIdleBelowMs }`; @param log optional diagnostic sink */
	constructor(config, emit, log = () => {}) {
		this.config = config;
		this.emit = emit;
		this.log = log;
		this.states = new Map();
	}

	stateOf(sessionId) {
		let state = this.states.get(sessionId);
		if (state === undefined) {
			state = newState();
			this.states.set(sessionId, state);
		}
		return state;
	}

	dispose(sessionId) {
		this.states.delete(sessionId);
	}

	notify(kind, skipIfIdleBelowMs = 0) {
		const bodyKey = {
			turnEnd: 'bodyTurnEnd',
			question: 'bodyQuestion',
			approval: 'bodyApproval'
		}[kind];
		if (!bodyKey) return;
		this.emit({
			title: this.config.title,
			body: this.config[bodyKey],
			skipIfIdleBelowMs
		});
	}

	handleSessionEvent(session, event) {
		if (session === null || session === undefined || event === null || event === undefined) return;
		if (isSubagentSession(session)) return;
		const state = this.stateOf(session.id);
		const data = event.data;

		switch (event.type) {
			case 'turn/start':
				state.turnStartMs = event.time;
				state.askedInTurn = false;
				state.currentTurn = typeof data?.turn === 'number' ? data.turn : null;
				state.currentStepKey = null;
				state.approvalNotifiedKey = null;
				state.lastApprovalToastAt = 0;
				state.lastAssistantText = '';
				state.lastUsage = undefined;
				return;

			case 'step/start':
				state.currentStepKey = typeof data?.turn === 'number' && typeof data?.step === 'number'
					? `${data.turn}:${data.step}`
					: null;
				if (typeof data?.turn === 'number') state.currentTurn = data.turn;
				state.approvalNotifiedKey = null;
				state.lastApprovalToastAt = 0;
				return;

			case 'step/end':
				state.currentStepKey = null;
				return;

			case 'assistant/message':
				if (typeof data?.turn === 'number' && typeof data?.step === 'number') {
					state.currentTurn = data.turn;
					state.currentStepKey = `${data.turn}:${data.step}`;
				} else if (typeof data?.turn === 'number') {
					state.currentTurn = data.turn;
				}
				{
					const text = textOfMessage(data?.message);
					if (text.length > 0) state.lastAssistantText = text;
				}
				if (data?.usage !== undefined) state.lastUsage = data.usage;
				return;

			case 'turn/end': {
				const kind = data?.reason?.kind === undefined || data?.reason?.kind === null
					? 'unknown'
					: String(data.reason.kind);
				if (kind !== 'completed') return;
				const askedInTurn = state.askedInTurn;
				state.askedInTurn = false;
				if (this.config.suppressTurnEndAfterAsk && askedInTurn) {
					this.log('info', 'turn-end toast suppressed after an ask', { turn: data?.turn });
					return;
				}
				if (!this.config.notifyOnTurnEnd) return;
				const elapsed = state.turnStartMs > 0 ? Math.max(0, event.time - state.turnStartMs) : 0;
				if (state.turnStartMs > 0 && elapsed < this.config.minTurnMs) {
					this.log('info', 'turn too short for a toast', { elapsed, minTurnMs: this.config.minTurnMs });
					return;
				}
				this.log('info', 'turn finished', {
					session: session.id,
					elapsedMs: elapsed,
					tokens: typeof state.lastUsage?.totalTokens === 'number' ? state.lastUsage.totalTokens : undefined,
					answerChars: state.lastAssistantText.length
				});
				this.notify('turnEnd', this.config.quietWhenActiveMs);
				return;
			}

			default:
				return;
		}
	}

	handleQuestion(request) {
		if (request === null || request === undefined || typeof request !== 'object') return;
		const agent = request.agent;
		if (agent !== undefined && agent !== null && isSubagentSession(agent.session)) return;
		this.log('info', 'user question observed', {
			session: agent?.id,
			questions: Array.isArray(request.questions) ? request.questions.length : 0
		});
		if (!this.config.notifyOnQuestion) return;
		if (agent !== undefined && agent !== null) this.stateOf(agent.id).askedInTurn = true;
		this.notify('question');
	}

	handleApproval(request) {
		if (request === null || request === undefined || typeof request !== 'object') return;
		const agent = request.agent;
		if (agent !== undefined && agent !== null && isSubagentSession(agent.session)) return;
		this.log('info', 'approval observed', { session: agent?.id, tool: request.toolName });
		if (!this.config.notifyOnApproval) return;

		if (agent !== undefined && agent !== null) {
			const state = this.stateOf(agent.id);
			state.askedInTurn = true;
			const key = state.currentStepKey;
			const now = Date.now();
			if (key !== null) {
				if (state.approvalNotifiedKey === key) {
					this.log('info', 'approval toast coalesced', { session: agent.id, key, tool: request.toolName });
					return;
				}
				state.approvalNotifiedKey = key;
				state.lastApprovalToastAt = now;
			} else {
				// Plugin loaded mid-step: only coalesce a truly simultaneous burst.
				if (state.lastApprovalToastAt > 0 && now - state.lastApprovalToastAt < APPROVAL_FALLBACK_MS) {
					this.log('info', 'approval toast coalesced', { session: agent.id, key: 'fallback-window', tool: request.toolName });
					return;
				}
				state.lastApprovalToastAt = now;
			}
		}
		this.notify('approval');
	}
}
