import { createTag, invalidate, serverAction, serverLoader } from 'reknew';

export interface UserProfile {
  id: string;
  name: string;
  email: string;
  isLoggedIn: boolean;
}

export const UserTag = createTag(() => 'user-profile');

let currentUser: UserProfile = {
  id: 'u123',
  name: 'Antigravity User',
  email: 'dev@reknew.dev',
  isLoggedIn: true,
};

export const userProfileLoader = serverLoader(
  async () => {
    return currentUser;
  },
  {
    scope: 'private',
    schema: { parse: (val: unknown) => (val && typeof val === 'object' ? val : {}) },
    cacheTag: () => [UserTag()],
    staleTime: 5_000,
  },
);

export const logoutAction = serverAction(
  async () => {
    currentUser = {
      id: 'guest',
      name: 'Guest',
      email: '',
      isLoggedIn: false,
    };
    await invalidate(UserTag());
    return { ok: true, userScope: 'guest' };
  },
  {
    schema: { parse: (val: unknown) => (val && typeof val === 'object' ? val : {}) },
  },
);
