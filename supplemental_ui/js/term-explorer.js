/*
 * Term recommendation explorer.
 *
 * Loaded only on pages that set `:page-termexplorer:` (see partials/head-styles.hbs).
 * Renders into <div id="term-explorer">. Data comes from two CSV files in
 * supplemental_ui/data/term-recommendations/:
 *
 *   guides.csv  guide, element, level, option, group
 *     For one guide + element + level, rows with the same option number belong
 *     together (all their groups apply), and different option numbers are
 *     alternatives (any one of them is enough). Option 1 is the preferred one.
 *
 *   terms.csv   IRI, element, grouping, term_requirement
 *     A grouping is a set of terms. term_requirement says whether the term is
 *     required or only recommended within that set.
 *
 * On top of that, the page enriches every term (definition, examples and the
 * table(s) it lives in) with live data from TDWG, fetched in the background
 * once the page is shown. See "TDWG details" below. If TDWG cannot be reached
 * the page keeps working from the two CSV files alone.
 *
 *   data-tdwg-url   optional attribute on the <script> tag; base URL of the
 *                   tdwg/dwc repository (default: GitHub raw, master branch).
 */
(function () {
  'use strict'

  var script = document.currentScript
  var DATA_URL = (script && script.getAttribute('data-data-url')) || '../_/data/term-recommendations/'
  var ENV = (script && script.getAttribute('data-env')) || ''
  var LEVEL_ORDER = ['required', 'recommended', 'share if available']
  var NAMESPACES = [
    { iri: 'http://rs.tdwg.org/dwc/terms/', prefix: 'dwc', label: 'Darwin Core' },
    { iri: 'http://rs.tdwg.org/eco/terms/', prefix: 'eco', label: 'Humboldt Extension' },
    { iri: 'http://rs.tdwg.org/dwc/iri/', prefix: 'dwciri', label: 'Darwin Core IRI' },
    { iri: 'http://purl.org/dc/terms/', prefix: 'dcterms', label: 'Dublin Core' },
  ]
  var GUIDE_COLOURS = 6

  var COPY_LABEL = 'Copy terms'
  var XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  // The IPT manual, linked from the note next to the Save button.
  var IPT_URL = (script && script.getAttribute('data-ipt-url')) || 'https://ipt.gbif.org/manual/en/ipt/latest/'

  // Where the TDWG details come from (all paths are relative to TDWG_URL).
  var TDWG_URL = (script && script.getAttribute('data-tdwg-url')) || 'https://raw.githubusercontent.com/tdwg/dwc/master/'
  var TDWG_TIMEOUT = 15000
  var DWC = 'http://rs.tdwg.org/dwc/terms/'
  var ECO = 'http://rs.tdwg.org/eco/terms/'
  var DC_NS = 'http://purl.org/dc/terms/'
  var GBIF_EXT_NS = 'http://rs.gbif.org/extension/'
  // The two ways of grouping terms into tables. The first is the default.
  var FORMATS = [
    { id: 'dwc-a', label: 'DwC-A', title: 'Darwin Core Archive' },
    { id: 'dwc-dp', label: 'DwC-DP', title: 'Darwin Core Data Package' },
  ]
  // Darwin Core Archive: one descriptor per core / extension.
  var DWCA_TABLES = [
    { id: 'event', label: 'Event', kind: 'core', path: 'dwc-a/schemas/core/event.xml', rowType: DWC + 'Event' },
    { id: 'occurrence', label: 'Occurrence', kind: 'core', path: 'dwc-a/schemas/core/occurrence.xml', rowType: DWC + 'Occurrence' },
    // The extension also lists a few dwc: terms; the page shows only its own eco: terms (`only`).
    { id: 'humboldt', label: 'Humboldt', kind: 'extension', path: 'dwc-a/schemas/extension/humboldt.xml', rowType: ECO + 'Event', only: ECO },
  ]
  // Darwin Core Data Package: consolidated field and table lists.
  var DWCDP_FIELDS = 'build/dwc-dp/dwc-dp-fields.csv'
  var DWCDP_TABLES = 'build/dwc-dp/dwc-dp-tables.csv'
  // Every version of every term; only used for terms the sources above do not describe.
  var TERM_VERSIONS = 'vocabulary/term_versions.csv'

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init)
  else init()

  // ---------------------------------------------------------------- loading

  function init () {
    var root = document.getElementById('term-explorer')
    if (!root) return
    root.classList.add('term-explorer')
    root.setAttribute('aria-busy', 'true')
    root.replaceChildren(el('p', { className: 'te-status' }, 'Loading term recommendations…'))

    Promise.all([fetchCSV(DATA_URL + 'terms.csv'), fetchCSV(DATA_URL + 'guides.csv')])
      .then(function (r) {
        var data = buildModel(r[0], r[1])
        root.removeAttribute('aria-busy')
        var explorer = new Explorer(root, data)
        explorer.start()
        // Background enrichment: never blocks or breaks the page.
        loadTdwg(allIris(data)).then(function (tdwg) { explorer.attachTdwg(tdwg) })
      })
      .catch(function (e) {
        root.removeAttribute('aria-busy')
        root.replaceChildren(el('div', { className: 'te-error', role: 'alert' }, [
          el('strong', null, 'The term recommendations could not be loaded. '),
          e.message + ' ',
          'The data is also available as ',
          el('a', { href: DATA_URL + 'guides.csv' }, 'guides.csv'), ' and ',
          el('a', { href: DATA_URL + 'terms.csv' }, 'terms.csv'), '.',
        ]))
        if (window.console) console.error('[term-explorer]', e)
      })
  }

  function fetchCSV (url) {
    return fetch(url, { cache: 'no-cache' }).then(function (res) {
      if (!res.ok) throw new Error('Could not fetch ' + url + ' (HTTP ' + res.status + ').')
      return res.text()
    }).then(parseCSV)
  }

  // RFC 4180-ish parser (quoted fields, escaped quotes, CRLF). Returns array of objects keyed by header.
  function parseCSV (text) {
    text = text.replace(/^﻿/, '')
    var rows = []
    var row = []
    var field = ''
    var inQuotes = false
    for (var i = 0; i < text.length; i++) {
      var c = text[i]
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++ } else inQuotes = false
        } else field += c
      } else if (c === '"') inQuotes = true
      else if (c === ',') { row.push(field.trim()); field = '' } else if (c === '\n') {
        row.push(field.trim()); field = ''
        if (row.some(Boolean)) rows.push(row)
        row = []
      } else if (c !== '\r') field += c
    }
    if (inQuotes) throw new Error('A CSV file contains an unclosed quoted field.')
    row.push(field.trim())
    if (row.some(Boolean)) rows.push(row)
    if (!rows.length) return []
    var headers = rows[0]
    return rows.slice(1).map(function (values) {
      var o = {}
      headers.forEach(function (h, j) { o[h] = (values[j] || '').trim() })
      return o
    })
  }

  // ---------------------------------------------------------------- TDWG details

  /*
   * loadTdwg(iris) resolves (it never rejects) to
   *
   *   info        Map  IRI -> { label, definition, comments, examples, source }
   *   placements  { 'dwc-a': Map, 'dwc-dp': Map }
   *               IRI -> [ { table, field, ref, isTable, required, group } ]
   *               table  = key into tables[format]; field = column / property name
   *               ref    = DwC-DP foreign key, i.e. a reference to another
   *                        table, not a field the table owns
   *               isTable = the IRI is the class the DwC-DP table itself represents
   *   tables      { 'dwc-a': [ { id, label, kind, count } ],
   *                 'dwc-dp': [ { id, label, description } ] }
   *   errors      strings, one per source that could not be loaded
   *
   * Definitions and examples are taken from the first source that has them:
   * Darwin Core Archive, then Darwin Core Data Package, then (only if some
   * term is still undescribed) TDWG's term_versions.csv.
   */
  function loadTdwg (iris) {
    var tdwg = {
      info: new Map(),
      placements: { 'dwc-a': new Map(), 'dwc-dp': new Map() },
      tables: { 'dwc-a': [], 'dwc-dp': [] },
      errors: [],
    }
    return Promise.all([settle(loadDwca()), settle(loadDwcdp())]).then(function (r) {
      if (r[0].ok) mergeDwca(tdwg, r[0].value); else tdwg.errors.push(r[0].error.message)
      if (r[1].ok) mergeDwcdp(tdwg, r[1].value); else tdwg.errors.push(r[1].error.message)
      var missing = iris.filter(function (i) { return !tdwg.info.has(i) })
      if (!missing.length) return tdwg
      return settle(fetchRemote(TERM_VERSIONS).then(parseCSV)).then(function (v) {
        if (v.ok) mergeVersions(tdwg, v.value, missing); else tdwg.errors.push(v.error.message)
        return tdwg
      })
    }).catch(function (e) {
      // Defensive: whatever went wrong, hand back what we have.
      tdwg.errors.push(e.message)
      return tdwg
    })
  }

  function settle (promise) {
    return promise.then(function (value) { return { ok: true, value: value } },
      function (error) { return { ok: false, error: error } })
  }

  function fetchRemote (path) {
    var url = /^https?:/.test(path) ? path : TDWG_URL + path
    var timer
    var timeout = new Promise(function (resolve, reject) {
      timer = setTimeout(function () { reject(new Error('Timed out fetching ' + url + '.')) }, TDWG_TIMEOUT)
    })
    var request = fetch(url).then(function (res) {
      if (!res.ok) throw new Error('Could not fetch ' + url + ' (HTTP ' + res.status + ').')
      return res.text()
    }, function () {
      throw new Error('Could not fetch ' + url + ' (network error, or blocked by the browser).')
    })
    return Promise.race([request, timeout]).then(
      function (v) { clearTimeout(timer); return v },
      function (e) { clearTimeout(timer); throw e })
  }

  // ---- Darwin Core Archive: GBIF-style extension descriptors (XML)

  function loadDwca () {
    return Promise.all(DWCA_TABLES.map(function (t) {
      return settle(fetchRemote(t.path).then(function (xml) { return parseDwcaDescriptor(xml, t) }))
    })).then(function (results) {
      var out = { tables: [], errors: [] }
      results.forEach(function (r, i) {
        if (r.ok) out.tables.push({ table: DWCA_TABLES[i], properties: r.value })
        else out.errors.push(r.error.message)
      })
      return out
    })
  }

  function parseDwcaDescriptor (xml, table) {
    var doc = new DOMParser().parseFromString(xml, 'application/xml')
    if (doc.getElementsByTagName('parsererror').length) throw new Error(table.path + ' is not valid XML.')
    var nodes = doc.getElementsByTagNameNS(GBIF_EXT_NS, 'property')
    var props = []
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i]
      var iri = n.getAttribute('qualName')
      if (!iri) continue
      props.push({
        iri: iri,
        field: n.getAttribute('name') || '',
        label: n.getAttribute('label') || '',
        group: n.getAttribute('group') || '',
        definition: n.getAttributeNS(DC_NS, 'description') || '',
        comments: n.getAttribute('comments') || '',
        examples: n.getAttribute('examples') || '',
        required: n.getAttribute('required') === 'true',
      })
    }
    if (!props.length) throw new Error(table.path + ' lists no properties.')
    return props
  }

  function mergeDwca (tdwg, result) {
    result.errors.forEach(function (e) { tdwg.errors.push(e) })
    result.tables.forEach(function (t) {
      tdwg.tables['dwc-a'].push({ id: t.table.id, label: t.table.label, kind: t.table.kind, count: t.properties.length })
      t.properties.forEach(function (p) {
        addPlacement(tdwg, 'dwc-a', p.iri, { table: t.table.id, field: p.field, ref: false, isTable: false, required: p.required, group: p.group })
        addInfo(tdwg, p.iri, { label: p.label, definition: p.definition, comments: p.comments, examples: p.examples, source: 'dwc-a' })
      })
    })
  }

  // ---- Darwin Core Data Package: consolidated field / table lists (CSV)

  function loadDwcdp () {
    return Promise.all([fetchRemote(DWCDP_TABLES).then(parseCSV), fetchRemote(DWCDP_FIELDS).then(parseCSV)])
      .then(function (r) {
        requireColumns(r[0], ['name', 'title', 'dcterms:isVersionOf', 'status'], DWCDP_TABLES)
        requireColumns(r[1], ['table', 'name', 'key', 'title', 'dcterms:isVersionOf', 'status'], DWCDP_FIELDS)
        return { tables: r[0], fields: r[1] }
      })
  }

  function mergeDwcdp (tdwg, result) {
    // 'defer' marks material that is not part of the published version yet.
    result.tables.forEach(function (t) {
      if (t.status === 'defer') return
      tdwg.tables['dwc-dp'].push({ id: t.name, label: t.title || t.name, description: t.description })
      if (t['dcterms:isVersionOf']) {
        addPlacement(tdwg, 'dwc-dp', t['dcterms:isVersionOf'], { table: t.name, field: '', ref: false, isTable: true, required: false, group: '' })
        addInfo(tdwg, t['dcterms:isVersionOf'], { label: t.title, definition: t.description, comments: t.notes, examples: t.example, source: 'dwc-dp' })
      }
    })
    result.fields.forEach(function (f) {
      if (f.status === 'defer' || !f['dcterms:isVersionOf']) return
      var ref = f.key === 'fk' || f.key === 'wfk'
      addPlacement(tdwg, 'dwc-dp', f['dcterms:isVersionOf'], { table: f.table, field: f.name, ref: ref, isTable: false, required: f.required === 'TRUE', group: '' })
      // A foreign key's wording describes the link, not the term, so it is not used as the term's definition.
      if (!ref) addInfo(tdwg, f['dcterms:isVersionOf'], { label: f.title, definition: f.description, comments: f.notes, examples: f.example, source: 'dwc-dp' })
    })
  }

  // ---- term_versions.csv: last resort for terms nobody above describes

  function mergeVersions (tdwg, rows, missing) {
    var wanted = new Set(missing)
    var best = new Map()
    rows.forEach(function (r) {
      if (!wanted.has(r.term_iri)) return
      var prev = best.get(r.term_iri)
      var better = !prev ||
        (r.status === 'recommended' && prev.status !== 'recommended') ||
        (r.status === prev.status && r.issued > prev.issued)
      if (better) best.set(r.term_iri, r)
    })
    best.forEach(function (r, iri) {
      addInfo(tdwg, iri, { label: r.label, definition: r.definition, comments: r.comments, examples: r.examples, source: 'term-versions' })
    })
  }

  function addPlacement (tdwg, format, iri, placement) {
    var map = tdwg.placements[format]
    if (!map.has(iri)) map.set(iri, [])
    map.get(iri).push(placement)
  }

  function addInfo (tdwg, iri, info) {
    if (tdwg.info.has(iri) || !info.definition) return
    tdwg.info.set(iri, info)
  }

  function allIris (data) {
    var seen = new Set()
    data.termsByGroup.forEach(function (terms) { terms.forEach(function (t) { seen.add(t.iri) }) })
    return Array.from(seen)
  }

  /* Counts and gaps, for the diagnostics box. */
  function summariseTdwg (tdwg, iris) {
    function list (pred) { return iris.filter(pred) }
    function home (format) {
      return function (iri) {
        return (tdwg.placements[format].get(iri) || []).some(function (p) {
          var t = format === 'dwc-a' && DWCA_TABLES.filter(function (x) { return x.id === p.table })[0]
          return !p.ref && !(t && t.only && iri.indexOf(t.only) !== 0)
        })
      }
    }
    return {
      total: iris.length,
      undescribed: list(function (i) { return !tdwg.info.has(i) }),
      fromVersions: list(function (i) { return tdwg.info.has(i) && tdwg.info.get(i).source === 'term-versions' }),
      noDwca: list(function (i) { return !home('dwc-a')(i) }),
      noDwcdp: list(function (i) { return !home('dwc-dp')(i) }),
    }
  }

  // ---------------------------------------------------------------- model

  function requireColumns (rows, cols, name) {
    if (!rows.length) throw new Error(name + ' is empty.')
    var missing = cols.filter(function (c) { return !(c in rows[0]) })
    if (missing.length) throw new Error(name + ' is missing the column(s): ' + missing.join(', ') + '.')
  }

  function buildModel (termRows, guideRows) {
    requireColumns(termRows, ['IRI', 'element', 'grouping', 'term_requirement'], 'terms.csv')
    requireColumns(guideRows, ['guide', 'element', 'level', 'option', 'group'], 'guides.csv')
    var warnings = []

    var termsByGroup = new Map()
    var elements = []
    termRows.forEach(function (r, i) {
      if (!r.IRI || !r.grouping) {
        warnings.push('terms.csv line ' + (i + 2) + ': missing IRI or grouping, row ignored.')
        return
      }
      var t = describeTerm(r.IRI)
      t.element = r.element
      t.group = r.grouping
      t.requirement = (r.term_requirement || 'required').toLowerCase()
      if (!termsByGroup.has(t.group)) termsByGroup.set(t.group, [])
      termsByGroup.get(t.group).push(t)
      if (r.element && elements.indexOf(r.element) < 0) elements.push(r.element)
    })

    var guides = []
    var levels = []
    var recs = []
    guideRows.forEach(function (r, i) {
      var line = 'guides.csv line ' + (i + 2) + ': '
      if (!r.guide || !r.element || !r.level || !r.group) {
        warnings.push(line + 'missing guide, element, level or group, row ignored.')
        return
      }
      var option = Number(r.option)
      if (!Number.isFinite(option)) {
        warnings.push(line + 'option "' + r.option + '" is not a number, treated as 1.')
        option = 1
      }
      if (!termsByGroup.has(r.group)) warnings.push(line + 'group "' + r.group + '" has no terms in terms.csv.')
      var level = r.level.toLowerCase()
      if (guides.indexOf(r.guide) < 0) guides.push(r.guide)
      if (levels.indexOf(level) < 0) levels.push(level)
      if (elements.indexOf(r.element) < 0) elements.push(r.element)
      recs.push({ guide: r.guide, element: r.element, level: level, option: option, group: r.group })
    })
    levels.sort(function (a, b) { return rank(LEVEL_ORDER, a) - rank(LEVEL_ORDER, b) })

    if (warnings.length && window.console) warnings.forEach(function (w) { console.warn('[term-explorer]', w) })
    return { termsByGroup: termsByGroup, recs: recs, guides: guides, levels: levels, elements: elements, warnings: warnings }
  }

  function describeTerm (iri) {
    var ns = NAMESPACES.filter(function (n) { return iri.indexOf(n.iri) === 0 })[0]
    var local = iri.replace(/\/+$/, '').split(/[/#]/).pop()
    return { iri: iri, local: local, name: ns ? ns.prefix + ':' + local : local, namespace: ns ? ns.label : '' }
  }

  function rank (order, v) {
    var i = order.indexOf(v)
    return i < 0 ? order.length : i
  }

  // ---------------------------------------------------------------- query

  /*
   * Returns, per element, the "rules" that apply. A rule is one guide + level,
   * with its options (each option = list of groups). Identical rules from
   * different guides are merged so they are shown once.
   */
  function computeRules (data, state) {
    var byKey = new Map()
    data.recs.forEach(function (r) {
      if (!state.guides.has(r.guide)) return
      // Levels are cumulative: choosing "recommended" also brings in everything "required".
      if (rank(data.levels, r.level) > rank(data.levels, state.level)) return
      var key = r.guide + '\u0000' + r.element + '\u0000' + r.level
      if (!byKey.has(key)) byKey.set(key, { guide: r.guide, element: r.element, level: r.level, options: new Map() })
      var opts = byKey.get(key).options
      if (!opts.has(r.option)) opts.set(r.option, [])
      if (opts.get(r.option).indexOf(r.group) < 0) opts.get(r.option).push(r.group)
    })

    var merged = new Map()
    byKey.forEach(function (rule) {
      var options = Array.from(rule.options.keys()).sort(function (a, b) { return a - b }).map(function (n) {
        return { number: n, groups: rule.options.get(n).slice().sort() }
      })
      var signature = rule.element + '\u0000' + rule.level + '\u0000' + JSON.stringify(options)
      if (!merged.has(signature)) {
        merged.set(signature, { element: rule.element, level: rule.level, guides: [], options: options })
      }
      merged.get(signature).guides.push(rule.guide)
    })

    var byElement = new Map()
    data.elements.forEach(function (e) { byElement.set(e, []) })
    merged.forEach(function (rule) {
      rule.guides.sort(function (a, b) { return data.guides.indexOf(a) - data.guides.indexOf(b) })
      rule.alternatives = rule.options.length - 1
      if (!state.alternatives) rule.options = rule.options.slice(0, 1)
      rule.options.forEach(function (o) {
        o.terms = []
        o.groups.forEach(function (g) {
          (data.termsByGroup.get(g) || []).forEach(function (t) {
            if (o.terms.indexOf(t) < 0) o.terms.push(t)
          })
        })
      })
      byElement.get(rule.element).push(rule)
    })
    byElement.forEach(function (rules) {
      rules.sort(function (a, b) {
        return rank(data.levels, a.level) - rank(data.levels, b.level) ||
          data.guides.indexOf(a.guides[0]) - data.guides.indexOf(b.guides[0])
      })
    })
    return byElement
  }

  /* Flatten rules into unique terms, each with the guide/level/option reasons it is listed. */
  function flattenTerms (rules, data) {
    var byIri = new Map()
    rules.forEach(function (rule) {
      rule.options.forEach(function (opt) {
        opt.terms.forEach(function (t) {
          if (!byIri.has(t.iri)) byIri.set(t.iri, { term: t, reasons: [] })
          rule.guides.forEach(function (g) {
            byIri.get(t.iri).reasons.push({ guide: g, level: rule.level, option: opt.number, group: t.group })
          })
        })
      })
    })
    return Array.from(byIri.values()).sort(function (a, b) {
      return bestLevel(a, data) - bestLevel(b, data) ||
        rank(['required'], a.term.requirement) - rank(['required'], b.term.requirement)
    })
  }

  function bestLevel (item, data) {
    return Math.min.apply(null, item.reasons.map(function (r) { return rank(data.levels, r.level) }))
  }

  function matches (term, q) {
    return !q || term.name.toLowerCase().indexOf(q) >= 0 || term.iri.toLowerCase().indexOf(q) >= 0
  }

  // ---------------------------------------------------------------- UI

  function Explorer (root, data) {
    this.root = root
    this.data = data
    this.state = this.readState()
    this.tdwg = null // null while the TDWG details are loading
    this.expanded = new Set() // rows whose definition is open; survives re-rendering
    this.rowSeq = 0
    this.saveOnce = true // "List each term only once" in the Save menu
  }

  Explorer.prototype.readState = function () {
    var p = new URLSearchParams(window.location.search)
    var data = this.data
    var guides = p.getAll('guide').filter(function (g) { return data.guides.indexOf(g) >= 0 })
    var level = p.get('level')
    // Old links may say level=all; with cumulative levels that is simply the weakest level.
    if (level === 'all') level = data.levels[data.levels.length - 1]
    if (data.levels.indexOf(level) < 0) level = data.levels[0]
    return {
      guides: new Set(guides.length ? guides : data.guides.slice(0, 1)),
      level: level,
      alternatives: p.get('alternatives') === '1',
      format: p.get('format') === 'dwc-dp' ? 'dwc-dp' : FORMATS[0].id,
      q: p.get('q') || '',
    }
  }

  Explorer.prototype.writeState = function () {
    var s = this.state
    var p = new URLSearchParams(window.location.search)
    ;['guide', 'level', 'alternatives', 'format', 'q'].forEach(function (k) { p.delete(k) })
    this.data.guides.forEach(function (g) { if (s.guides.has(g)) p.append('guide', g) })
    p.set('level', s.level)
    if (s.alternatives) p.set('alternatives', '1')
    if (s.format !== FORMATS[0].id) p.set('format', s.format)
    if (s.q) p.set('q', s.q)
    var url = window.location.pathname + '?' + p.toString() + window.location.hash
    try { window.history.replaceState(null, '', url) } catch (e) { /* ignore, e.g. file:// */ }
  }

  Explorer.prototype.start = function () {
    var self = this
    var data = this.data
    var s = this.state
    var uid = 'te-' + Math.random().toString(36).slice(2, 8)
    this.uid = uid

    // Guides: toggle chips. A selected guide shows a ×, an unselected one a +.
    var guideList = el('div', { className: 'te-guides' })
    data.guides.forEach(function (g, i) {
      var input = el('input', { type: 'checkbox', value: g, checked: s.guides.has(g) })
      input.addEventListener('change', function () {
        if (input.checked) s.guides.add(g); else s.guides.delete(g)
        self.update()
      })
      guideList.appendChild(el('label', { className: 'te-guide ' + guideClass(i) }, [
        input, el('span', { className: 'te-guide-name' }, g), el('span', { className: 'te-guide-mark', 'aria-hidden': 'true' }),
      ]))
    })
    var guideActions = el('div', { className: 'te-guide-actions' }, [
      button('Select all', 'te-link', function () { data.guides.forEach(function (g) { s.guides.add(g) }); self.syncGuides(); self.update() }),
      button('Clear', 'te-link', function () { s.guides.clear(); self.syncGuides(); self.update() }),
    ])

    // Level: one at a time, stacked. Each level includes the stronger ones above it.
    var levelGroup = el('div', { className: 'te-segmented te-stacked te-levels', role: 'radiogroup' })
    data.levels.forEach(function (lv) {
      var input = el('input', { type: 'radio', name: uid + '-level', value: lv, checked: s.level === lv })
      input.addEventListener('change', function () { s.level = lv; self.update() })
      levelGroup.appendChild(el('label', null, [input, el('span', null, capitalise(lv))]))
    })
    this.levelHint = el('p', { className: 'te-hint', 'aria-live': 'polite' })

    // Choices: where a guide allows alternatives, show only the preferred one or all of them.
    this.choiceGroup = el('div', { className: 'te-segmented', role: 'radiogroup' })
    ;[[false, 'one', '1 choice'], [true, 'all', 'All choices']].forEach(function (c) {
      var input = el('input', { type: 'radio', name: uid + '-choices', value: c[1], checked: s.alternatives === c[0] })
      input.addEventListener('change', function () { s.alternatives = c[0]; self.update() })
      self.choiceGroup.appendChild(el('label', null, [input, el('span', null, c[2])]))
    })

    // Format: how the terms are grouped into tables.
    this.formatGroup = el('div', { className: 'te-segmented', role: 'radiogroup' })
    FORMATS.forEach(function (f) {
      var input = el('input', { type: 'radio', name: uid + '-format', value: f.id, checked: s.format === f.id })
      input.addEventListener('change', function () { s.format = f.id; self.update() })
      self.formatGroup.appendChild(el('label', { title: f.title }, [input, el('span', null, f.label)]))
    })

    // Search
    var search = el('input', { type: 'search', id: uid + '-q', placeholder: 'e.g. latitude, eco:, protocol', value: s.q, autocomplete: 'off' })
    search.addEventListener('input', function () { s.q = search.value.trim(); self.update() })

    this.guideList = guideList
    this.summary = el('p', { className: 'te-summary', 'aria-live': 'polite' })
    this.results = el('div', { className: 'te-results' })
    this.copyButton = button(COPY_LABEL, 'te-button', function () { self.copyNames() })
    var actions = el('div', { className: 'te-actions' }, [this.copyButton, this.renderSave()])

    var children = []
    if (data.warnings.length && ENV !== 'prod') {
      children.push(el('details', { className: 'te-warnings' }, [
        el('summary', null, data.warnings.length + ' data problem(s) found in the CSV files (only shown outside production)'),
        el('ul', null, data.warnings.map(function (w) { return el('li', null, w) })),
      ]))
    }
    children.push(
      el('div', { className: 'te-controls' }, [
        group(uid, 'level', 'Recommendation level', [levelGroup, this.levelHint]),
        group(uid, 'guides', 'Guides', [guideList, guideActions]),
        group(uid, 'choices', 'Choices', [
          this.choiceGroup,
          el('p', { className: 'te-hint' }, 'Where a guide allows alternatives, show only the preferred choice or all of them.'),
        ]),
        group(uid, 'format', 'Format', [
          this.formatGroup,
          el('p', { className: 'te-hint' }, 'Group the terms by the tables of a Darwin Core Archive or of a Darwin Core Data Package.'),
        ]),
        el('div', { className: 'te-field te-field-search' }, [
          el('label', { htmlFor: uid + '-q', className: 'te-label' }, 'Filter terms'), search,
        ]),
      ]),
      el('div', { className: 'te-results-header' }, [this.summary, actions]),
      this.saveStatus = el('p', { className: 'te-save-status', role: 'status' }),
      el('p', { className: 'te-ipt' }, [
        'Publishing through the GBIF IPT? ',
        el('a', { href: IPT_URL, target: '_blank', rel: 'noopener' }, 'See the IPT manual'),
        '.',
      ]),
      this.results,
      el('p', { className: 'te-source' }, [
        'Source data: ', el('a', { href: DATA_URL + 'guides.csv' }, 'guides.csv'), ' · ',
        el('a', { href: DATA_URL + 'terms.csv' }, 'terms.csv'),
      ])
    )
    this.root.replaceChildren.apply(this.root, children)
    this.update()
  }

  /* "Also includes required terms." under every level except the strongest. */
  Explorer.prototype.syncLevelHint = function () {
    var levels = this.data.levels
    var i = levels.indexOf(this.state.level)
    var stronger = levels.slice(0, Math.max(i, 0))
    this.levelHint.textContent = stronger.length ? 'Also includes ' + stronger.join(' and ') + ' terms.' : ''
  }

  Explorer.prototype.setAlternatives = function (on) {
    this.state.alternatives = on
    this.choiceGroup.querySelectorAll('input').forEach(function (i) { i.checked = (i.value === 'all') === on })
    this.update()
  }

  Explorer.prototype.syncGuides = function () {
    var s = this.state
    this.guideList.querySelectorAll('input').forEach(function (i) { i.checked = s.guides.has(i.value) })
  }

  Explorer.prototype.update = function () {
    this.render()
    this.syncSave()
  }

  /*
   * The terms to show: one entry per information element and term, with the
   * guides that ask for it. `q` is the text filter (empty = no filtering).
   */
  Explorer.prototype.collect = function (q) {
    var s = this.state
    var data = this.data
    var entries = []
    var hiddenAlternatives = 0
    computeRules(data, s).forEach(function (rules, element) {
      rules.forEach(function (r) { hiddenAlternatives += s.alternatives ? 0 : r.alternatives })
      flattenTerms(rules, data).forEach(function (it) {
        if (matches(it.term, q)) entries.push({ element: element, term: it.term, reasons: it.reasons })
      })
    })
    return { entries: entries, hiddenAlternatives: hiddenAlternatives }
  }

  Explorer.prototype.render = function () {
    var self = this
    var data = this.data
    var s = this.state
    this.writeState()
    this.syncLevelHint()
    this.view = []
    this.rowSeq = 0

    if (!s.guides.size) {
      this.summary.textContent = ''
      this.results.replaceChildren(el('p', { className: 'te-empty' }, 'Select at least one guide to see its terms.'))
      return
    }

    var q = s.q.toLowerCase()
    var multi = s.guides.size > 1
    var collected = this.collect(q)
    var entries = collected.entries // one per information element + term
    var hiddenAlternatives = collected.hiddenAlternatives
    var allTerms = new Map()
    entries.forEach(function (e) { self.track(e.term, e.reasons, allTerms) })

    var layout = this.tdwg && entries.length ? this.layoutTables(entries) : null

    // Summary
    var n = allTerms.size
    var tables = layout && !layout.fallback ? layout.cards.length : 0
    var parts = [n + ' term' + (n === 1 ? '' : 's') + (tables ? ' in ' + tables + ' table' + (tables === 1 ? '' : 's') : '')]
    if (multi && n) {
      var shared = 0
      allTerms.forEach(function (guides) { if (guides.size === s.guides.size) shared++ })
      if (shared) parts.push(shared + ' asked for by ' + (s.guides.size === 2 ? 'both' : 'all ' + s.guides.size) + ' selected guides')
    }
    this.summary.replaceChildren(document.createTextNode(parts.join(' · ') + '.'))
    if (hiddenAlternatives && n) {
      this.summary.appendChild(document.createTextNode(' '))
      this.summary.appendChild(button(hiddenAlternatives + ' alternative choice' + (hiddenAlternatives === 1 ? '' : 's') + ' hidden — show', 'te-link', function () {
        self.setAlternatives(true)
      }))
    }

    if (!entries.length) {
      this.results.replaceChildren(el('p', { className: 'te-empty' },
        q ? 'No terms match “' + s.q + '”.' : 'The selected guide(s) have no terms at this level.'))
      return
    }
    if (!layout) {
      this.results.replaceChildren(el('p', { className: 'te-status' }, 'Loading table information from TDWG…'))
      return
    }
    this.results.replaceChildren.apply(this.results, this.renderLayout(layout))
  }

  /*
   * Sorts the entries into the tables of the chosen format: Event, Occurrence
   * and Humboldt for a Darwin Core Archive; the event, survey, protocol, …
   * tables of a Darwin Core Data Package. A term that lives in several tables
   * is listed in each of them; one that lives in none goes to `unplaced`. If
   * the TDWG details are missing or incomplete, everything goes into a single
   * list.
   */
  Explorer.prototype.layoutTables = function (entries) {
    var format = this.state.format
    var tables = this.tdwg.tables[format]
    var placements = this.tdwg.placements[format]
    var complete = format === 'dwc-a' ? tables.length === DWCA_TABLES.length : tables.length > 0
    if (!complete) {
      return { fallback: true, unplaced: [], cards: [{ id: 'all', label: 'All terms', kind: '', entries: entries }] }
    }
    var only = {} // table id -> the namespace it is limited to
    if (format === 'dwc-a') DWCA_TABLES.forEach(function (t) { if (t.only) only[t.id] = t.only })
    var byId = {}
    var cards = tables.map(function (t) {
      var card = { id: t.id, label: t.label, kind: t.kind || '', entries: [], note: only[t.id] ? 'Only the terms in the eco: namespace.' : '' }
      byId[t.id] = card
      return card
    })
    var unplaced = []
    entries.forEach(function (e) {
      var local = e.term.iri.split('/').pop()
      var chosen = {} // table id -> the placement to show (preferably the field named like the term)
      ;(placements.get(e.term.iri) || []).forEach(function (p) {
        if (p.ref || !byId[p.table]) return
        if (only[p.table] && e.term.iri.indexOf(only[p.table]) !== 0) return
        if (!chosen[p.table] || (p.field === local && chosen[p.table].field !== local)) chosen[p.table] = p
      })
      var ids = Object.keys(chosen)
      if (!ids.length) unplaced.push(e)
      ids.forEach(function (id) {
        byId[id].entries.push({ element: e.element, term: e.term, reasons: e.reasons, field: chosen[id].field, isTable: chosen[id].isTable })
      })
    })
    return { fallback: false, unplaced: unplaced, cards: cards.filter(function (c) { return c.entries.length }) }
  }

  Explorer.prototype.renderLayout = function (layout) {
    var self = this
    var out = []
    var dwca = this.state.format === 'dwc-a'
    if (layout.fallback) {
      out.push(el('p', { className: 'te-note' }, 'The table information from TDWG could not be loaded, so the terms are not split by table and no definitions are shown.'))
    }
    // Archive: cores on the left, extensions on the right. Package: the tables are
    // dealt out to two columns so that both are about equally long. Stacked on narrow screens.
    var groups = dwca
      ? [layout.cards.filter(function (c) { return c.kind !== 'extension' }), layout.cards.filter(function (c) { return c.kind === 'extension' })]
      : balance(layout.cards)
    var columns = groups.filter(function (cards) { return cards.length }).map(function (cards) {
      return el('div', { className: 'te-col' }, cards.map(function (c) { return self.renderCard(c) }))
    })
    out.push(el('div', { className: 'te-tables' + (columns.length > 1 ? ' te-two-col' : '') }, columns))
    if (layout.unplaced.length) {
      out.push(el('div', { className: 'te-tables' }, el('div', { className: 'te-col' }, this.renderCard({
        id: 'unplaced',
        label: dwca ? 'Not in a Darwin Core Archive table' : 'Not in a Darwin Core Data Package table',
        kind: '',
        note: dwca
          ? 'TDWG does not list these terms in the Event, Occurrence or Humboldt tables used by Darwin Core Archives.'
          : 'TDWG does not list these terms in any table of the Darwin Core Data Package.',
        entries: layout.unplaced,
      }))))
    }
    return out
  }

  /* One table: a header with the name and term count, then the terms under their information element. */
  Explorer.prototype.renderCard = function (card) {
    var self = this
    var headingId = this.uid + '-' + card.id + '-h'
    var data = this.data
    // One row per term. A term the guides list under several information elements is
    // merged into one row. Strongest level first; ties keep the order of the information elements.
    var merged = new Map()
    card.entries.forEach(function (e) {
      var row = merged.get(e.term.iri)
      if (row) {
        row.reasons = row.reasons.concat(e.reasons)
      } else {
        merged.set(e.term.iri, { term: e.term, reasons: e.reasons.slice(), field: e.field, isTable: e.isTable, order: data.elements.indexOf(e.element), seq: merged.size })
      }
    })
    function strongest (row) {
      return Math.min.apply(null, row.reasons.map(function (r) { return rank(data.levels, r.level) }))
    }
    var rows = Array.from(merged.values()).sort(function (a, b) {
      return strongest(a) - strongest(b) || a.order - b.order || a.seq - b.seq
    })
    var body = el('tbody', null, [])
    rows.forEach(function (row) { self.renderRow(body, card, row) })
    var count = rows.length
    var table = el('table', { className: 'te-table te-fields', 'aria-labelledby': headingId }, [
      el('thead', null, el('tr', null, [
        el('th', { scope: 'col' }, 'Field name'),
        el('th', { scope: 'col' }, el('abbr', { title: 'Recommendation level' }, 'Rec. level')),
        el('th', { scope: 'col' }, 'Guides'),
      ])),
      body,
    ])
    return el('section', { className: 'te-card' }, [
      el('div', { className: 'te-card-head' }, [
        el('h3', { id: headingId }, card.label),
        el('span', { className: 'te-count', title: count + (count === 1 ? ' term' : ' terms') + ' in this table' }, String(count)),
        card.kind ? el('span', { className: 'te-card-kind' }, card.kind) : null,
      ]),
      card.note ? el('p', { className: 'te-card-note' }, card.note) : null,
      el('div', { className: 'te-table-wrap' }, table),
    ])
  }

  Explorer.prototype.renderRow = function (body, card, e) {
    var self = this
    var t = e.term
    var info = this.tdwg.info.get(t.iri)
    var key = card.id + '|' + t.iri
    var open = this.expanded.has(key)
    var detailId = this.uid + '-r' + (++this.rowSeq)

    var lead
    var detail = null
    if (info) {
      detail = el('tr', { className: 'te-detail', id: detailId, hidden: !open },
        el('td', { colSpan: 3 }, this.detailContent(t, info)))
      lead = el('button', {
        type: 'button',
        className: 'te-info',
        'aria-expanded': open ? 'true' : 'false',
        'aria-controls': detailId,
        'aria-label': 'Definition and example of ' + t.name,
      }, 'i')
      lead.addEventListener('click', function () {
        var expand = lead.getAttribute('aria-expanded') !== 'true'
        lead.setAttribute('aria-expanded', expand ? 'true' : 'false')
        detail.hidden = !expand
        if (expand) self.expanded.add(key); else self.expanded.delete(key)
      })
    } else {
      lead = el('span', { className: 'te-info-spacer', 'aria-hidden': 'true' })
    }

    var perGuide = this.guideLevels(e.reasons)
    var chips = function () { return perGuide.map(function (g) { return self.guideChip(g.guide, g.level) }) }
    var alternative = e.reasons.every(function (r) { return r.option > 1 })
    body.appendChild(el('tr', { className: 'te-row' }, [
      el('td', null, el('div', { className: 'te-field-cell' }, [lead, this.termCell(t, alternative, e)])),
      el('td', { className: 'te-level-cell' }, this.levelPill(perGuide)),
      el('td', null, el('div', { className: 'te-why' }, chips())),
    ]))
    if (detail) body.appendChild(detail)
  }

  Explorer.prototype.detailContent = function (t, info) {
    var list = el('dl', { className: 'te-detail-list' })
    function add (label, content) {
      list.appendChild(el('dt', null, label))
      list.appendChild(el('dd', null, content))
    }
    if (info.examples) add('Example', richText(info.examples))
    if (info.comments) add('Comments', richText(info.comments))
    add('IRI', el('a', { href: t.iri, target: '_blank', rel: 'noopener' }, t.iri))
    return el('div', { className: 'te-detail-body' }, [el('p', { className: 'te-detail-def' }, richText(info.definition)), list])
  }

  /* The guides that list a term, with the strongest level each gives it. */
  Explorer.prototype.guideLevels = function (reasons) {
    var data = this.data
    var best = new Map()
    reasons.forEach(function (r) {
      if (!best.has(r.guide) || rank(data.levels, r.level) < rank(data.levels, best.get(r.guide))) best.set(r.guide, r.level)
    })
    return Array.from(best.keys())
      .sort(function (a, b) { return data.guides.indexOf(a) - data.guides.indexOf(b) })
      .map(function (g) { return { guide: g, level: best.get(g) } })
  }

  /* One pill: the strongest level; the tooltip spells it out when the guides disagree. */
  Explorer.prototype.levelPill = function (perGuide) {
    var data = this.data
    var strongest = perGuide.map(function (g) { return g.level })
      .sort(function (a, b) { return rank(data.levels, a) - rank(data.levels, b) })[0]
    var differ = perGuide.some(function (g) { return g.level !== strongest })
    return el('span', {
      className: 'te-level te-level-' + slug(strongest),
      title: differ ? perGuide.map(function (g) { return g.guide + ': ' + g.level }).join('\n') : null,
    }, capitalise(strongest))
  }

  Explorer.prototype.track = function (term, reasons, allTerms) {
    if (!allTerms.has(term.iri)) allTerms.set(term.iri, new Set())
    reasons.forEach(function (r) { allTerms.get(term.iri).add(r.guide) })
    var view = this.view
    reasons.forEach(function (r) { view.push({ term: term, reason: r }) })
  }

  /* Called once the TDWG details have loaded (or failed to). Re-renders so the details show up. */
  Explorer.prototype.attachTdwg = function (tdwg) {
    this.tdwg = tdwg
    if (ENV !== 'prod') {
      if (this.diag) this.diag.remove()
      this.diag = this.renderDiagnostics(tdwg)
      this.root.insertBefore(this.diag, this.root.firstChild)
      window.termExplorerDebug = { data: this.data, tdwg: tdwg, explorer: this }
    }
    if (tdwg.errors.length && window.console) tdwg.errors.forEach(function (e) { console.warn('[term-explorer]', e) })
    this.update()
  }

  Explorer.prototype.renderDiagnostics = function (tdwg) {
    var iris = allIris(this.data)
    var sum = summariseTdwg(tdwg, iris)
    function names (list) {
      var shown = list.slice(0, 8).map(function (i) { return describeTerm(i).name }).join(', ')
      return list.length > 8 ? shown + ' … (' + list.length + ' in total)' : shown
    }
    var items = [
      sum.total - sum.undescribed.length + ' of ' + sum.total + ' terms have a definition from TDWG' +
        (sum.fromVersions.length ? ' (' + sum.fromVersions.length + ' only from term_versions.csv: ' + names(sum.fromVersions) + ')' : '') + '.',
    ]
    if (sum.undescribed.length) items.push('No definition found for: ' + names(sum.undescribed) + '.')
    ;[['dwc-a', 'Darwin Core Archive', sum.noDwca], ['dwc-dp', 'Darwin Core Data Package', sum.noDwcdp]].forEach(function (f) {
      var tables = tdwg.tables[f[0]]
      if (!tables.length) return
      items.push(f[1] + ': ' + tables.length + ' tables loaded; ' + (sum.total - f[2].length) + ' of ' + sum.total +
        ' terms have a home table' + (f[2].length ? ' (none for: ' + names(f[2]) + ')' : '') + '.')
    })
    tdwg.errors.forEach(function (e) { items.push('Problem: ' + e) })
    return el('details', { className: 'te-diag' + (tdwg.errors.length ? ' te-diag-problem' : '') }, [
      el('summary', null, 'TDWG details: ' + (tdwg.errors.length ? tdwg.errors.length + ' problem(s)' : 'loaded') + ' (only shown outside production)'),
      el('ul', null, items.map(function (i) { return el('li', null, i) })),
    ])
  }

  Explorer.prototype.termCell = function (t, alternative, entry) {
    var nodes = [el('a', { className: 'te-term', href: t.iri, target: '_blank', rel: 'noopener', title: t.iri }, breakable(t.name))]
    if (t.requirement !== 'required') {
      nodes.push(el('span', { className: 'te-tag te-tag-muted', title: 'Part of the set, but not required within it (' + t.requirement + ')' }, 'optional'))
    }
    // Where the table calls the field something else (e.g. protocol_pk), say so.
    if (entry && entry.field && entry.field !== t.iri.split('/').pop()) {
      nodes.push(el('span', { className: 'te-fieldname', title: 'The name of this field in the table' }, entry.field))
    }
    if (entry && entry.isTable) {
      nodes.push(el('span', { className: 'te-tag te-tag-muted', title: 'This term is the table itself, not a field in it' }, 'table'))
    }
    if (alternative) {
      nodes.push(el('span', { className: 'te-tag te-tag-muted', title: 'An alternative choice: providing this instead of the preferred choice is enough' }, 'alternative'))
    }
    return el('span', { className: 'te-term-cell' }, nodes)
  }

  Explorer.prototype.guideChip = function (g, level) {
    return el('span', { className: 'te-chip ' + guideClass(this.data.guides.indexOf(g)), title: level ? g + ' · ' + level : g }, g)
  }

  Explorer.prototype.uniqueNames = function () {
    var seen = []
    this.view.forEach(function (v) { if (seen.indexOf(v.term.name) < 0) seen.push(v.term.name) })
    return seen
  }

  Explorer.prototype.copyNames = function () {
    var btn = this.copyButton
    var text = this.uniqueNames().join('\n')
    var done = function (msg) {
      btn.textContent = msg
      setTimeout(function () { btn.textContent = COPY_LABEL }, 1800)
    }
    if (!text) return done('Nothing to copy')
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function () { done('Copied ✓') }, function () { fallbackCopy(text); done('Copied ✓') })
    } else { fallbackCopy(text); done('Copied ✓') }
  }

  Explorer.prototype.downloadCSV = function () {
    var rows = [['element', 'term', 'iri', 'requirement_in_set', 'guide', 'level', 'option', 'set']]
    var seen = new Set()
    this.view.forEach(function (v) {
      var row = [v.term.element, v.term.name, v.term.iri, v.term.requirement, v.reason.guide, v.reason.level, v.reason.option, v.reason.group]
      var key = row.join('\u0000')
      if (!seen.has(key)) { seen.add(key); rows.push(row) }
    })
    var csv = rows.map(function (r) { return r.map(csvCell).join(',') }).join('\r\n') + '\r\n'
    saveBlob(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }), 'gbif-term-recommendations.csv')
  }

  // ---------------------------------------------------------------- Save: empty archive, empty Excel

  /*
   * What a saved file contains. The text filter is ignored; the guides, level,
   * choices and format are not. Returns null until the TDWG details are in.
   *
   * Darwin Core Archive: Event is the core, and every other table that is on
   * screen (Occurrence, Humboldt) is an extension, so no table disappears.
   * Each file starts with eventID, the column that links an extension to the
   * core; Occurrence also gets occurrenceID, its own identifier. The tables
   * overlap (an Occurrence holds all the event terms too). With `once` set
   * each term is put in one table only, the most specific: Event, then
   * Humboldt, then Occurrence; a table that is left with no terms of its own
   * keeps just its identifier columns (listed in `noOwn`).
   *
   * Data Package: one table per card, with the fields shown. A term that two
   * tables both have is two different fields there, so nothing is merged. A
   * table whose only term is the table itself has no fields (`noFields`).
   *
   * `others` are the terms that belong to no table of the format. The Excel
   * file lists them on a sheet of their own, so that nothing is lost silently.
   */
  Explorer.prototype.saveTables = function () {
    if (!this.tdwg) return null
    var collected = this.collect('')
    var layout = this.layoutTables(collected.entries)
    if (layout.fallback) return null
    var dwca = this.state.format === 'dwc-a'
    var once = dwca && this.saveOnce
    var cards = {}
    layout.cards.forEach(function (c) { cards[c.id] = c })
    function columns (card, skip) {
      var seen = {}
      var out = []
      ;(card ? card.entries : []).forEach(function (e) {
        if (e.isTable || !e.field || skip.indexOf(e.field) >= 0 || seen[e.field]) return
        seen[e.field] = true
        out.push({ name: e.field, iri: e.term.iri })
      })
      return out
    }
    var tables = []
    var noOwn = []
    var noFields = []
    if (dwca) {
      var link = { name: 'eventID', iri: DWC + 'eventID' }
      var keys = { event: [link], occurrence: [link, { name: 'occurrenceID', iri: DWC + 'occurrenceID' }], humboldt: [link] }
      var taken = {}
      var own = {} // table id -> the columns it holds besides its identifiers
      ;(once ? ['event', 'humboldt', 'occurrence'] : ['event', 'occurrence', 'humboldt']).forEach(function (id) {
        own[id] = columns(cards[id], keys[id].map(function (k) { return k.name })).filter(function (c) {
          if (!once) return true
          if (taken[c.iri]) return false
          taken[c.iri] = true
          return true
        })
        if (once && id !== 'event' && cards[id] && !own[id].length) noOwn.push(cards[id].label)
      })
      DWCA_TABLES.forEach(function (t) {
        if (t.id !== 'event' && !cards[t.id]) return
        tables.push({ id: t.id, label: t.label, file: t.id + '.txt', rowType: t.rowType, core: t.id === 'event', columns: keys[t.id].concat(own[t.id]) })
      })
    } else {
      layout.cards.forEach(function (c) {
        var cols = columns(c, [])
        if (cols.length) tables.push({ id: c.id, label: c.label, file: c.id + '.csv', columns: cols })
        else noFields.push(c.label)
      })
    }
    var names = []
    var otherIris = []
    var seen = {}
    layout.unplaced.forEach(function (e) {
      if (seen[e.term.iri]) return
      seen[e.term.iri] = true
      names.push(describeTerm(e.term.iri).name)
      otherIris.push(e.term.iri)
    })
    return {
      tables: tables,
      others: names.length ? { label: dwca ? 'Not in DwC-A' : 'Not in DwC-DP', columns: names, iris: otherIris } : null,
      noOwn: noOwn,
      noFields: noFields,
      empty: !collected.entries.length,
    }
  }

  /* One sentence on what was just saved, so nothing about the file is a surprise. */
  Explorer.prototype.saySaved = function (filename, plan, parts, isExcel) {
    var text = 'Saved ' + filename + ' with ' + plural(parts.length, parts.kind) + ': ' +
      parts.map(function (p) {
        return p.name + ' (' + plural(p.n, 'column') + (p.blue ? ', ' + p.blue + ' in blue' : '') + ')'
      }).join(', ') + '.'
    // In the Excel file Humboldt shares the Event sheet, so it cannot be a table of its own there.
    var noOwn = plan.noOwn.filter(function (l) { return !(isExcel && l === 'Humboldt') })
    if (noOwn.length) text += ' ' + noOwn.join(' and ') + (noOwn.length === 1 ? ' has' : ' have') + ' only identifier columns: all its other terms are in another table.'
    if (plan.noFields.length) text += ' ' + plan.noFields.join(' and ') + ' left out: no fields, only the table itself.'
    if (plan.others && !isExcel) text += ' ' + plural(plan.others.columns.length, 'term') + ' in no table of this format ' + (plan.others.columns.length === 1 ? 'is' : 'are') + ' not included.'
    if (isExcel && parts.some(function (p) { return p.blue })) text += ' Blue headings are Humboldt (eco:) terms.'
    this.saveStatus.textContent = text
  }

  Explorer.prototype.saveArchive = function () {
    var plan = this.saveTables()
    if (!plan || plan.empty || this.state.format !== 'dwc-a') return
    var files = [{ name: 'meta.xml', data: metaXml(plan.tables) }]
    plan.tables.forEach(function (t) {
      files.push({ name: t.file, data: t.columns.map(function (c) { return c.name }).join('\t') + '\n' })
    })
    saveBlob(zip(files, 'application/zip'), 'empty-dwc-a.zip')
    var parts = plan.tables.map(function (t) { return { name: t.file, n: t.columns.length } })
    parts.kind = 'table'
    this.saySaved('empty-dwc-a.zip', plan, parts, false)
  }

  /*
   * The sheets of the Excel file. Humboldt is not a sheet of its own: its terms
   * join the Event sheet, after the others, so that one sheet holds everything
   * about an event. Every heading gets a note with the term's definition;
   * headings of eco: terms (Humboldt) are blue, the others green.
   */
  Explorer.prototype.excelSheets = function (plan) {
    var self = this
    var dwca = this.state.format === 'dwc-a'
    var humboldt = dwca ? plan.tables.filter(function (t) { return t.id === 'humboldt' })[0] : null
    var sheets = []
    plan.tables.forEach(function (t) {
      if (humboldt && t.id === 'humboldt') return
      var columns = t.columns.slice()
      if (dwca && t.id === 'event') {
        var have = {}
        columns.forEach(function (c) { have[c.name] = true })
        if (humboldt) humboldt.columns.forEach(function (c) { if (!have[c.name]) { have[c.name] = true; columns.push(c) } })
        columns = columns.filter(function (c) { return !isEco(c.iri) }).concat(columns.filter(function (c) { return isEco(c.iri) }))
      }
      sheets.push({ name: t.label, columns: columns.map(function (c) { return self.headerCell(c) }) })
    })
    if (plan.others) {
      sheets.push({ name: plan.others.label, columns: plan.others.iris.map(function (iri, i) {
        return self.headerCell({ name: plan.others.columns[i], iri: iri })
      }) })
    }
    return sheets
  }

  /* A column heading: its text, its colour and the note shown when the mouse is over it. */
  Explorer.prototype.headerCell = function (c) {
    var eco = isEco(c.iri)
    var info = this.tdwg && this.tdwg.info.get(c.iri)
    var body = []
    if (eco) body.push('Humboldt Extension term (eco:)')
    body.push(info ? noTicks(info.definition) : 'No definition found at TDWG.')
    if (info && info.examples) body.push('Example: ' + shorten(noTicks(info.examples), 280))
    return { name: c.name, style: eco ? 2 : 1, note: { title: describeTerm(c.iri).name, body: body.join('\n') } }
  }

  Explorer.prototype.saveExcel = function () {
    var plan = this.saveTables()
    if (!plan || plan.empty || !(plan.tables.length || plan.others)) return
    var sheets = this.excelSheets(plan)
    var filename = 'empty-' + this.state.format + '.xlsx'
    saveBlob(zip(xlsxParts(sheets), XLSX_TYPE), filename)
    var parts = sheets.map(function (sh) {
      return { name: sh.name, n: sh.columns.length, blue: sh.columns.filter(function (c) { return c.style === 2 }).length }
    })
    parts.kind = 'sheet'
    this.saySaved(filename, plan, parts, true)
  }

  /* The Save button with its menu: a <details>, so it opens and closes without scripting. */
  Explorer.prototype.renderSave = function () {
    var self = this
    var items = {}
    function item (key, title, onClick) {
      var b = el('button', { type: 'button', className: 'te-menu-item' }, [
        el('strong', null, title), el('small', { className: 'te-menu-hint' }),
      ])
      b.addEventListener('click', function () { details.open = false; onClick() })
      items[key] = b
      return b
    }
    var summary = el('summary', { className: 'te-button te-save-button' }, [
      'Save', el('span', { className: 'te-save-arrow', 'aria-hidden': 'true' }),
    ])
    this.saveNote = el('p', { className: 'te-menu-note' })
    this.onceInput = el('input', { type: 'checkbox', checked: this.saveOnce })
    this.onceInput.addEventListener('change', function () {
      self.saveOnce = self.onceInput.checked
      self.syncSave()
    })
    this.onceHint = el('small', { className: 'te-menu-hint' })
    this.onceRow = el('label', { className: 'te-menu-option' }, [
      this.onceInput, el('span', null, [el('strong', null, 'List each term only once'), this.onceHint]),
    ])
    var details = el('details', { className: 'te-save' }, [
      summary,
      el('div', { className: 'te-menu' }, [
        item('archive', 'Empty archive (.zip)', function () { self.saveArchive() }),
        item('excel', 'Empty Excel (.xlsx)', function () { self.saveExcel() }),
        item('csv', 'Terms as CSV', function () { self.downloadCSV() }),
        this.onceRow,
        this.saveNote,
      ]),
    ])
    details.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && details.open) { details.open = false; summary.focus() }
    })
    document.addEventListener('click', function (e) { if (!details.contains(e.target)) details.open = false })
    this.saveItems = items
    return details
  }

  /* Enables the menu entries that make sense right now and says why the others do not. */
  Explorer.prototype.syncSave = function () {
    var items = this.saveItems
    if (!items) return
    this.saveStatus.textContent = ''
    var plan = this.saveTables()
    var dwca = this.state.format === 'dwc-a'
    var why = !this.state.guides.size ? 'Select at least one guide.'
      : !this.tdwg ? 'Waiting for the table information from TDWG.'
      : !plan ? 'The table information from TDWG could not be loaded.'
      : plan.empty ? 'No terms at this level.' : ''
    function set (key, hint, reason) {
      var b = items[key]
      b.disabled = !!reason
      b.querySelector('.te-menu-hint').textContent = reason || hint
    }
    set('archive', 'A Darwin Core Archive: meta.xml and one empty tab-separated file per table.',
      why || (dwca ? '' : 'Only available for DwC-A for now.'))
    var nothing = plan && !plan.empty && !plan.tables.length && !plan.others
    set('excel', (dwca
      ? 'One sheet per table; Humboldt (eco:) terms are added to the Event sheet under blue headings. '
      : 'One sheet per table; headings of eco: terms are blue. ') +
      'Hover a heading to read the definition. Terms in no table go on a sheet of their own.',
      why || (nothing ? 'These terms have no fields to list.' : ''))
    set('csv', 'The recommendations below as a list, with their guides and levels.', this.view.length ? '' : 'Nothing to save.')
    this.onceRow.hidden = !dwca
    this.onceInput.checked = this.saveOnce
    this.onceHint.textContent = this.saveOnce
      ? 'A term several tables have goes in the most specific one: Event, then Humboldt, then Occurrence.'
      : 'Every table lists all of its terms, so shared terms repeat from one file to the next.'
    var notes = []
    if (plan && !plan.empty) {
      if (plan.noOwn.length) notes.push(plan.noOwn.join(' and ') + (plan.noOwn.length === 1 ? ' has' : ' have') + ' no terms of its own here, so it only has its identifier columns.')
      if (plan.noFields.length) notes.push(plan.noFields.join(' and ') + ' has no fields here and is left out.')
      if (plan.others) notes.push(plural(plan.others.columns.length, 'term') + ' in no table of this format: listed on the Excel sheet “' + plan.others.label + '”, not in the archive.')
    }
    this.saveNote.textContent = notes.join(' ')
  }

  // ---------------------------------------------------------------- helpers

  function el (tag, props, children) {
    var node = document.createElement(tag)
    if (props) {
      Object.keys(props).forEach(function (k) {
        var v = props[k]
        if (v === undefined || v === null || v === false) return
        if (k in node && k !== 'role' && k.indexOf('aria-') !== 0) node[k] = v
        else node.setAttribute(k, v === true ? '' : v)
      })
    }
    ;[].concat(children === undefined ? [] : children).forEach(function (c) {
      if (c === null || c === undefined || c === false) return
      node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c)
    })
    return node
  }

  function button (label, className, onClick) {
    var b = el('button', { type: 'button', className: className }, label)
    b.addEventListener('click', onClick)
    return b
  }

  function isEco (iri) { return iri.indexOf(ECO) === 0 }
  function noTicks (text) { return String(text || '').replace(/`/g, '') }
  function shorten (text, n) { return text.length > n ? text.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : text }

  function plural (n, word) { return n + ' ' + word + (n === 1 ? '' : 's') }

  function saveBlob (blob, filename) {
    var url = URL.createObjectURL(blob)
    var a = el('a', { href: url, download: filename })
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(function () { URL.revokeObjectURL(url) }, 1000)
  }

  function xmlEscape (v) {
    return String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  }

  /* meta.xml of a Darwin Core Archive: the Event core and its extensions. */
  function metaXml (tables) {
    function section (t) {
      var attrs = ' encoding="UTF-8" fieldsTerminatedBy="\\t" linesTerminatedBy="\\n" fieldsEnclosedBy="" ignoreHeaderLines="1" rowType="' + xmlEscape(t.rowType) + '"'
      var lines = ['  <' + (t.core ? 'core' : 'extension') + attrs + '>',
        '    <files><location>' + xmlEscape(t.file) + '</location></files>',
        t.core ? '    <id index="0"/>' : '    <coreid index="0"/>']
      t.columns.forEach(function (c, i) {
        if (i === 0 && !t.core) return // the link column is the coreid, not a field
        lines.push('    <field index="' + i + '" term="' + xmlEscape(c.iri) + '"/>')
      })
      lines.push('  </' + (t.core ? 'core' : 'extension') + '>')
      return lines.join('\n')
    }
    var ordered = tables.filter(function (t) { return t.core }).concat(tables.filter(function (t) { return !t.core }))
    return '<?xml version="1.0" encoding="UTF-8"?>\n<archive xmlns="http://rs.tdwg.org/dwc/text/">\n' + ordered.map(section).join('\n') + '\n</archive>\n'
  }

  /*
   * The files of an .xlsx workbook with one sheet per table: a bold, frozen
   * heading row and nothing else. sheets: [{ name, columns: [{ name, style, note }] }]
   * where style 1 is a green and 2 a blue heading, and note ({ title, body })
   * becomes the note that shows when the mouse is over the heading.
   */
  function xlsxParts (sheets) {
    var NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
    var REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
    var PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
    var head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    var used = {}
    var names = sheets.map(function (sh) {
      var base = sh.name.replace(/[\[\]:*?\/\\]/g, ' ').slice(0, 31) || 'Sheet'
      var name = base
      for (var n = 2; used[name.toLowerCase()]; n++) name = base.slice(0, 31 - String(n).length - 1) + ' ' + n
      used[name.toLowerCase()] = true
      return name
    })
    function hasNotes (sh) { return sh.columns.some(function (c) { return c.note }) }
    function sheetXml (sh) {
      var cells = sh.columns.map(function (c, i) {
        return '<c r="' + colName(i) + '1" s="' + c.style + '" t="inlineStr"><is><t>' + xmlEscape(c.name) + '</t></is></c>'
      }).join('')
      var cols = sh.columns.map(function (c, i) {
        return '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + Math.max(12, Math.min(42, c.name.length + 4)) + '" customWidth="1"/>'
      }).join('')
      return head + '<worksheet xmlns="' + NS + '" xmlns:r="' + REL + '"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
        '<sheetFormatPr defaultRowHeight="15"/><cols>' + cols + '</cols><sheetData><row r="1">' + cells + '</row></sheetData>' +
        (hasNotes(sh) ? '<legacyDrawing r:id="rId2"/>' : '') + '</worksheet>'
    }
    // The notes: the text (comments part) and the boxes Excel draws them in (a legacy VML drawing).
    var RPR = '<sz val="9"/><color indexed="81"/><rFont val="Tahoma"/><family val="2"/>'
    function commentsXml (sh) {
      var list = ''
      sh.columns.forEach(function (c, i) {
        if (!c.note) return
        list += '<comment ref="' + colName(i) + '1" authorId="0" shapeId="0"><text>' +
          '<r><rPr><b/>' + RPR + '</rPr><t xml:space="preserve">' + xmlEscape(c.note.title) + '</t></r>' +
          '<r><rPr>' + RPR + '</rPr><t xml:space="preserve">' + xmlEscape('\n' + c.note.body) + '</t></r></text></comment>'
      })
      return head + '<comments xmlns="' + NS + '"><authors><author>GBIF term recommendations</author></authors><commentList>' + list + '</commentList></comments>'
    }
    function vmlXml (sh, n) {
      var shapes = ''
      var k = 0
      sh.columns.forEach(function (c, i) {
        if (!c.note) return
        var chars = (c.note.title + '\n' + c.note.body).split('\n')
        var lines = chars.reduce(function (sum, l) { return sum + Math.max(1, Math.ceil(l.length / 52)) }, 0)
        var height = lines * 12 + 10
        k++
        shapes += '<v:shape id="_x0000_s' + (n * 1024 + k) + '" type="#_x0000_t202" style="position:absolute;margin-left:80pt;margin-top:5pt;width:290pt;height:' + height + 'pt;z-index:' + k + ';visibility:hidden" fillcolor="#ffffe1" o:insetmode="auto">' +
          '<v:fill color2="#ffffe1"/><v:shadow on="t" color="black" obscured="t"/><v:path o:connecttype="none"/>' +
          '<v:textbox style="mso-direction-alt:auto"><div style="text-align:left"></div></v:textbox>' +
          '<x:ClientData ObjectType="Note"><x:MoveWithCells/><x:SizeWithCells/><x:Anchor>' + [i + 1, 15, 0, 2, i + 5, 15, Math.ceil((height + 2) / 15), 4].join(', ') + '</x:Anchor>' +
          '<x:AutoFill>False</x:AutoFill><x:Row>0</x:Row><x:Column>' + i + '</x:Column></x:ClientData></v:shape>'
      })
      return '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">' +
        '<o:shapelayout v:ext="edit"><o:idmap v:ext="edit" data="' + n + '"/></o:shapelayout>' +
        '<v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe"><v:stroke joinstyle="miter"/><v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype>' +
        shapes + '</xml>'
    }
    var files = [
      { name: '[Content_Types].xml', data: head + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
        '<Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        sheets.map(function (sh, i) {
          return '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
            (hasNotes(sh) ? '<Override PartName="/xl/comments' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/>' : '')
        }).join('') + '</Types>' },
      { name: '_rels/.rels', data: head + '<Relationships xmlns="' + PKG + '"><Relationship Id="rId1" Type="' + REL + '/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
      { name: 'xl/workbook.xml', data: head + '<workbook xmlns="' + NS + '" xmlns:r="' + REL + '"><sheets>' +
        names.map(function (n, i) { return '<sheet name="' + xmlEscape(n) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>' }).join('') + '</sheets></workbook>' },
      { name: 'xl/_rels/workbook.xml.rels', data: head + '<Relationships xmlns="' + PKG + '">' +
        sheets.map(function (sh, i) { return '<Relationship Id="rId' + (i + 1) + '" Type="' + REL + '/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>' }).join('') +
        '<Relationship Id="rId' + (sheets.length + 1) + '" Type="' + REL + '/styles" Target="styles.xml"/></Relationships>' },
      { name: 'xl/styles.xml', data: head + '<styleSheet xmlns="' + NS + '"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
        '<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
        '<fill><patternFill patternType="solid"><fgColor rgb="FFEAF5E7"/><bgColor indexed="64"/></patternFill></fill>' +
        '<fill><patternFill patternType="solid"><fgColor rgb="FFD3E6F8"/><bgColor indexed="64"/></patternFill></fill></fills>' +
        '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
        '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
        '<xf numFmtId="0" fontId="1" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>' +
        '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>' },
    ]
    sheets.forEach(function (sh, i) {
      files.push({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: sheetXml(sh) })
      if (!hasNotes(sh)) return
      files.push({ name: 'xl/worksheets/_rels/sheet' + (i + 1) + '.xml.rels', data: head + '<Relationships xmlns="' + PKG + '">' +
        '<Relationship Id="rId1" Type="' + REL + '/comments" Target="../comments' + (i + 1) + '.xml"/>' +
        '<Relationship Id="rId2" Type="' + REL + '/vmlDrawing" Target="../drawings/vmlDrawing' + (i + 1) + '.vml"/></Relationships>' })
      files.push({ name: 'xl/comments' + (i + 1) + '.xml', data: commentsXml(sh) })
      files.push({ name: 'xl/drawings/vmlDrawing' + (i + 1) + '.vml', data: vmlXml(sh, i + 1) })
    })
    return files
  }

  function colName (i) {
    var s = ''
    for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s
    return s
  }

  /* A zip file without compression (these files are tiny). files: [{ name, data: string }] */
  var CRC_TABLE = (function () {
    var t = []
    for (var n = 0; n < 256; n++) {
      var c = n
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      t[n] = c >>> 0
    }
    return t
  })()

  function zip (files, type) {
    var enc = new TextEncoder()
    var now = new Date()
    var time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)
    var date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()
    var parts = []
    var central = []
    var offset = 0
    files.forEach(function (f) {
      var name = enc.encode(f.name)
      var data = enc.encode(f.data)
      var crc = 0xffffffff
      for (var i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)
      crc = (crc ^ 0xffffffff) >>> 0
      var local = new DataView(new ArrayBuffer(30))
      local.setUint32(0, 0x04034b50, true)
      local.setUint16(4, 20, true) // version needed
      local.setUint16(6, 0x0800, true) // UTF-8 names
      local.setUint16(10, time, true)
      local.setUint16(12, date, true)
      local.setUint32(14, crc, true)
      local.setUint32(18, data.length, true)
      local.setUint32(22, data.length, true)
      local.setUint16(26, name.length, true)
      parts.push(local.buffer, name, data)
      var entry = new DataView(new ArrayBuffer(46))
      entry.setUint32(0, 0x02014b50, true)
      entry.setUint16(4, 20, true)
      entry.setUint16(6, 20, true)
      entry.setUint16(8, 0x0800, true)
      entry.setUint16(12, time, true)
      entry.setUint16(14, date, true)
      entry.setUint32(16, crc, true)
      entry.setUint32(20, data.length, true)
      entry.setUint32(24, data.length, true)
      entry.setUint16(28, name.length, true)
      entry.setUint32(42, offset, true)
      central.push(entry.buffer, name)
      offset += 30 + name.length + data.length
    })
    var size = central.reduce(function (n, c) { return n + (c.byteLength !== undefined ? c.byteLength : c.length) }, 0)
    var end = new DataView(new ArrayBuffer(22))
    end.setUint32(0, 0x06054b50, true)
    end.setUint16(8, files.length, true)
    end.setUint16(10, files.length, true)
    end.setUint32(12, size, true)
    end.setUint32(16, offset, true)
    return new Blob(parts.concat(central, [end.buffer]), { type: type })
  }

  /* Deals cards out to two columns, each card to the shorter one, so that both end up about equally long. */
  function balance (cards) {
    var columns = [[], []]
    var load = [0, 0]
    cards.forEach(function (c) {
      var i = load[0] <= load[1] ? 0 : 1
      columns[i].push(c)
      load[i] += c.entries.length + 4
    })
    return columns
  }

  /* A labelled group of controls. A div, not a fieldset: a fieldset's legend sits in its border and fights with dividers. */
  function group (uid, name, title, children) {
    var id = uid + '-' + name
    return el('div', { className: 'te-field te-field-' + name, role: 'group', 'aria-labelledby': id + '-label' },
      [el('div', { className: 'te-legend', id: id + '-label' }, title)].concat(children))
  }
  /* A term name that may wrap at camelCase boundaries (<wbr>) instead of in the middle of a word. */
  function breakable (name) {
    var out = []
    name.split(/(?=[A-Z])/).forEach(function (part, i) {
      if (i) out.push(el('wbr'))
      out.push(part)
    })
    return out
  }
  /* Text with `backtick` spans shown as code. */
  function richText (s) {
    return String(s || '').split('`').map(function (part, i) { return i % 2 ? el('code', null, part) : part })
  }
  function guideClass (i) { return 'te-g' + (i % GUIDE_COLOURS) }
  function capitalise (s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s }
  function slug (s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-') }
  function csvCell (v) {
    v = String(v === undefined || v === null ? '' : v)
    return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v
  }

  function fallbackCopy (text) {
    var ta = el('textarea', { value: text })
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    try { document.execCommand('copy') } catch (e) { /* ignore */ }
    ta.remove()
  }
})()
