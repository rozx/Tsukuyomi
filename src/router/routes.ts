import type { RouteRecordRaw } from 'vue-router';
import { FEATURES } from 'src/constants/features';
import { buildLegacyBookSettingRedirect } from 'src/composables/book-details/book-notes-route';

const routes: RouteRecordRaw[] = [
  {
    path: '/',
    component: () => import('src/layouts/MainLayout.vue'),
    children: [
      { path: '', component: () => import('src/pages/IndexPage.vue') },
      { path: 'books', component: () => import('src/pages/BooksPage.vue') },
      // 静态段放在 books/:id 之前，避免 new 被当作书籍 ID
      { path: 'books/new/web', component: () => import('src/pages/BookSyncNewPage.vue') },
      // 兼容旧路径：术语 / 角色 / 记忆统一合并到设定笔记页，用 ?tab= 区分
      {
        path: 'books/:id/settings/:legacyTab(terms|characters|memory)',
        redirect: (to) =>
          buildLegacyBookSettingRedirect(to.params.id, to.params.legacyTab, to.query),
      },
      {
        path: 'books/:id/settings/:setting(notes|translation|update)',
        component: () => import('src/pages/BookDetailsPage.vue'),
      },
      { path: 'books/:id', component: () => import('src/pages/BookDetailsPage.vue') },
      {
        path: 'import/:taskId?',
        component: () => import('src/pages/ImportPage.vue'),
        // 回退关闭导入时回到首页，已保存的任务不受影响
        beforeEnter: () => FEATURES.importWorkspace || '/',
      },
      { path: 'ai', component: () => import('src/pages/AIPage.vue') },
      { path: 'mcp', component: () => import('src/pages/AgentMcpPage.vue') },
      { path: 'settings', component: () => import('src/pages/SettingsPage.vue') },
      { path: 'help/:docId?', component: () => import('src/pages/HelpPage.vue') },
    ],
  },

  // Always leave this as last one,
  // but you can also remove it
  {
    path: '/:catchAll(.*)*',
    component: () => import('src/pages/NotFoundPage.vue'),
  },
];

export default routes;
