import { createRouter, createWebHistory } from "vue-router";
import HomeView from "./views/HomeView.vue";
import RoomShell from "./components/RoomShell.vue";

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/", name: "home", component: HomeView },
    { path: "/s/:room", name: "room", component: RoomShell },
    { path: "/:pathMatch(.*)*", redirect: "/" },
  ],
});
