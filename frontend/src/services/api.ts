import axios from "axios";

const api = axios.create({
  baseURL: "",
  timeout: 0,
  withCredentials: true,
  headers: {
    Accept: "application/json",
  },
});

export default api;