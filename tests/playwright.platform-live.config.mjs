import {defineConfig} from '@playwright/test';
export default defineConfig({
  testDir:'.',
  testMatch:'platform-live.spec.js',
  workers:1,
  use:{baseURL:'http://127.0.0.1:5193', launchOptions:process.env.DOUGE_CHROMIUM_EXECUTABLE?{executablePath:process.env.DOUGE_CHROMIUM_EXECUTABLE}:{}}
});
