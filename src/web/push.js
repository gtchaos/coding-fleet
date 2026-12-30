self.addEventListener('push', (event) => {
  event.waitUntil(
    self.registration.showNotification('Fleet Remote', {
      body: event.data?.text() || 'Activity changed',
      icon: '/icon.svg',
      tag: 'fleet-activity',
    }),
  )
})
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(self.clients.openWindow('/#activity'))
})
