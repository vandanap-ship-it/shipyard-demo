import NextAuth, { NextAuthOptions } from 'next-auth'
import GoogleProvider from 'next-auth/providers/google'
import { PrismaAdapter } from '@auth/prisma-adapter'
import { prisma } from '@/lib/prisma'
import { signToken, setSessionCookie } from '@/lib/auth'
import { sendNewUserAlertEmail } from '@/lib/email'

const ALLOWED_DOMAIN = 'shipyard.studio'

// Per-email exceptions for users outside the workspace domain.
// Add an entry here (and redeploy) to grant access to a non-workspace gmail/etc.
const ALLOWED_EMAILS = new Set<string>([
  'productanalyst.wl@gmail.com',
])

const authOptions: NextAuthOptions = {
  adapter: PrismaAdapter(prisma) as any,
  providers: [
    GoogleProvider({
      clientId: process.env.GOOGLE_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
      // Allow a Google sign-in to link to a pre-created User row that shares
      // the same email. Without this, an admin pre-provisioning a user (User
      // row created before the person's first OAuth sign-in) causes an
      // OAuthAccountNotLinked error and locks them out. Safe here because the
      // only provider is Google (which verifies email ownership) and sign-in
      // is restricted to the shipyard.studio domain via the signIn callback.
      allowDangerousEmailAccountLinking: true,
    }),
  ],
  callbacks: {
    async signIn({ user }) {
      const email = (user.email ?? '').toLowerCase()
      if (email.endsWith(`@${ALLOWED_DOMAIN}`)) return true
      if (ALLOWED_EMAILS.has(email)) return true
      return `/login?error=domain`
    },
    async jwt({ token, user }) {
      if (user) {
        token.userId = user.id
        token.role = (user as any).role ?? 'member'
      }
      return token
    },
    async session({ session, token }) {
      if (session.user) {
        (session.user as any).id = token.userId
        ;(session.user as any).role = token.role
      }
      return session
    },
  },
  events: {
    async signIn({ user, isNewUser }) {
      // Ensure new OAuth users have active=true and a role
      if (isNewUser) {
        await prisma.user.update({
          where: { id: user.id },
          data: { active: true, role: 'member' },
        })
        // Alert the admin so they can grant workspace access promptly.
        // New users land on the "no workspaces" screen until an admin configures them.
        // ADMIN_ALERT_EMAIL defaults to Aarav; override via env var if needed.
        const adminEmail = process.env.ADMIN_ALERT_EMAIL || 'alerts@shipyard.studio'
        void sendNewUserAlertEmail({
          adminEmail,
          newUserName: user.name ?? null,
          newUserEmail: user.email ?? null,
        }).catch(err => console.error('[auth] new-user alert failed (non-fatal)', err))
      }
      // Issue our own JWT cookie so existing middleware/auth works
      const dbUser = await prisma.user.findUnique({ where: { id: user.id } })
      if (dbUser) {
        const token = await signToken({
          userId: dbUser.id,
          email: dbUser.email,
          name: dbUser.name,
          role: dbUser.role,
        })
        setSessionCookie(token)
      }
    },
  },
  pages: {
    signIn: '/login',
    error: '/login',
  },
  session: { strategy: 'jwt' },
}

const handler = NextAuth(authOptions)
export { handler as GET, handler as POST }
