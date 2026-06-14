import type { Metadata } from 'next'
import './globals.css'

export const metadata: Metadata = {
  title: 'Shipyard | Shipyard Workspace',
  description: 'A mindful space to plan, collaborate, and bring extraordinary visions to life.',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  )
}
