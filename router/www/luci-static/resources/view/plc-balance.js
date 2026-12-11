'use strict';
'require view';
'require fs';
'require ui';
'require poll';
'require dom';

const TOOL = '/usr/sbin/plc-balance';

function status() {
	return fs.exec_direct(TOOL, [ 'status' ], 'json').catch((e) => ({ error: e.message }));
}

function rate(v) {
	return (v == null) ? '-' : String(v);
}

function rateClass(v) {
	if (v == null) return '';
	if (v <= 9) return 'color:#c00';
	if (v < 50) return 'color:#c70';
	return 'color:#080';
}

return view.extend({
	load: status,

	renderSummary(st) {
		if (st.error)
			return E('div', { 'class': 'alert-message warning' }, _('Cannot read powerline status: %s').format(st.error));

		const c = st.coordinator;
		const pr = st.probe;
		const verdict = st.balanced
			? E('span', { 'style': 'color:#080;font-weight:bold' }, _('balanced'))
			: E('span', { 'style': 'color:#c00;font-weight:bold' }, _('not balanced') + ': ' + st.reasons.join('; '));

		const entry = (e) => e ? '%s - %s: %s'.format(e.time, e.result, e.text) : _('never');

		return E('table', { 'class': 'table' }, [
			E('tr', { 'class': 'tr' }, [ E('td', { 'class': 'td left', 'width': '25%' }, _('Coordinator (CCo)')),
				E('td', { 'class': 'td left' }, c ? '%s (%s)'.format(c.name || '?', c.mac) : _('none visible')) ]),
			E('tr', { 'class': 'tr' }, [ E('td', { 'class': 'td left' }, _('State')), E('td', { 'class': 'td left' }, verdict) ]),
			E('tr', { 'class': 'tr' }, [ E('td', { 'class': 'td left' }, _('Gateway probe')),
				E('td', { 'class': 'td left' }, pr ? '%s: avg %s ms, max %s ms, loss %d %%'.format(pr.target, pr.avg ?? '-', pr.max ?? '-', pr.loss) : '-') ]),
			E('tr', { 'class': 'tr' }, [ E('td', { 'class': 'td left' }, _('Last check')), E('td', { 'class': 'td left' }, entry(st.last_check)) ]),
			E('tr', { 'class': 'tr' }, [ E('td', { 'class': 'td left' }, _('Last rebalance')), E('td', { 'class': 'td left' }, entry(st.last_rebalance)) ]),
			E('tr', { 'class': 'tr' }, [ E('td', { 'class': 'td left' }, _('Rebalance running')),
				E('td', { 'class': 'td left' }, st.running ? E('em', {}, _('yes - resetting the coordinator and waiting for the new election')) : _('no')) ])
		]);
	},

	renderMatrix(st) {
		if (!st.stations) return E('div');
		const macs = st.stations.map((s) => s.mac);
		const byPair = {};
		(st.links || []).forEach((l) => { byPair[l.from + '>' + l.to] = l; });

		const head = E('tr', { 'class': 'tr table-titles' }, [ E('th', { 'class': 'th' }, _('Adapter')), E('th', { 'class': 'th' }, _('Role')) ]
			.concat(st.stations.map((s) => E('th', { 'class': 'th', 'title': s.mac }, s.name || s.mac))));

		const rows = st.stations.map((s) => E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left' }, [ E('strong', {}, s.name || s.mac), E('br'), E('small', {}, s.mac + (s.answers ? '' : ' - ' + _('answers no MME'))) ]),
			E('td', { 'class': 'td' }, s.role === 'CCO' ? E('strong', {}, 'CCo') : (s.role || '-'))
		].concat(macs.map((to) => {
			if (to === s.mac) return E('td', { 'class': 'td' }, '');
			const l = byPair[s.mac + '>' + to];
			if (!l) return E('td', { 'class': 'td' }, '-');
			return E('td', { 'class': 'td' }, [
				E('span', { 'style': rateClass(l.tx) }, rate(l.tx)), ' / ', E('span', { 'style': rateClass(l.rx) }, rate(l.rx))
			]);
		}))));

		return E('div', {}, [
			E('p', {}, _('Rates in Mbit/s as reported by the row adapter: TX to / RX from the column adapter. 9 is the idle fallback (ROBO), not necessarily a bad link. The gateway adapter often reports RX 0 although it works.')),
			E('table', { 'class': 'table' }, [ head ].concat(rows))
		]);
	},

	renderLog(st) {
		const entries = (st.log || []).slice().reverse();
		if (!entries.length) return E('p', {}, _('No entries yet.'));
		return E('table', { 'class': 'table' }, [
			E('tr', { 'class': 'tr table-titles' }, [ E('th', { 'class': 'th' }, _('Time')), E('th', { 'class': 'th' }, _('Event')),
				E('th', { 'class': 'th' }, _('Result')), E('th', { 'class': 'th' }, _('Details')) ])
		].concat(entries.map((e) => E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left', 'style': 'white-space:nowrap' }, e.time),
			E('td', { 'class': 'td left' }, e.event),
			E('td', { 'class': 'td left', 'style': (e.result === 'ok') ? 'color:#080' : (e.result === 'reset' ? '' : 'color:#c00') }, e.result),
			E('td', { 'class': 'td left' }, e.text)
		]))));
	},

	update(st) {
		dom.content(document.getElementById('plc-summary'), this.renderSummary(st));
		dom.content(document.getElementById('plc-matrix'), this.renderMatrix(st));
		dom.content(document.getElementById('plc-log'), this.renderLog(st));
		const btn = document.getElementById('plc-rebalance');
		if (btn) btn.disabled = !!st.running;
	},

	handleRebalance(ev) {
		if (!confirm(_('Reset the current coordinator to force a new election? The powerline network stalls for a few seconds.')))
			return;
		ev.target.disabled = true;
		return fs.exec_direct(TOOL, [ 'trigger' ], 'json').then((r) => {
			ui.addNotification(null, E('p', {}, r.started ? _('Rebalance started. This page refreshes on its own.') : _('A rebalance is already running.')), 'info');
			return status().then((st) => this.update(st));
		}).catch((e) => ui.addNotification(null, E('p', {}, e.message), 'danger'));
	},

	render(st) {
		const node = E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('Powerline network')),
			E('div', { 'class': 'cbi-map-descr' }, _('HomePlug AV coordinator watch. A cron job checks every 4 hours; when the coordinator sits on an avoided adapter or the gateway probe is slow, it resets the coordinator until the election lands well. Nothing is ever flashed.')),
			E('div', { 'class': 'cbi-section' }, [
				E('div', { 'id': 'plc-summary' }),
				E('div', { 'class': 'right' }, E('button', {
					'id': 'plc-rebalance', 'class': 'cbi-button cbi-button-action',
					'click': ui.createHandlerFn(this, 'handleRebalance')
				}, _('Rebalance now')))
			]),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Links')), E('div', { 'id': 'plc-matrix' }) ]),
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Log')), E('div', { 'id': 'plc-log' }) ])
		]);
		requestAnimationFrame(() => this.update(st));
		poll.add(() => status().then((s) => this.update(s)), 15);
		return node;
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
