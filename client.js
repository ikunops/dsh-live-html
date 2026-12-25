window.__ModuleLoader__.load({
  id: 'dsh-live-html',
  factory(require) {
    return {
      inject: ['sidebarRight'],
      apply(ctx) {
        // When a file is attached (attachSeq changes) or the host's loopback
        // page URL changes (new server port after a reload), open it in the
        // sidebar's Browser tab. The page itself then auto-reloads on edits.
        const KEY = '__dsh_live_html_opened__'
        let lastToken = ''
        try {
          lastToken = window.sessionStorage.getItem(KEY) || ''
        } catch (error) {
          void error
        }

        let inFlight = false
        let disposed = false
        const tick = async () => {
          if (inFlight || disposed) return
          inFlight = true
          try {
            const r = await fetch('/dsh-live-html/state', { cache: 'no-store' })
            if (!r.ok) return
            const s = await r.json()
            if (disposed) return
            if (s.attached && typeof s.url === 'string' && s.url !== '') {
              const token = String(s.attachSeq) + '|' + s.url
              if (token !== lastToken) {
                // Only remember the token after openTab succeeds, so a throw
                // (e.g. sidebar not mounted yet) is retried on the next tick.
                ctx.sidebarRight.openTab('browser', { params: { url: s.url } })
                lastToken = token
                try {
                  window.sessionStorage.setItem(KEY, token)
                } catch (error) {
                  void error
                }
              }
            }
          } catch (error) {
            void error
          } finally {
            inFlight = false
          }
        }

        ctx.effect(() => {
          const timer = window.setInterval(() => { void tick() }, 500)
          void tick()
          return () => {
            disposed = true
            window.clearInterval(timer)
          }
        })
      },
    }
  },
})
