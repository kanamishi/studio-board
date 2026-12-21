// The "requestviewer" front door. It passes every request (pages, API and live
// connections) to the main studio-board Worker over a service binding, so all
// boards and accounts stay where they are and the old address keeps working.
export default {
  fetch(request, env) {
    return env.APP.fetch(request);
  },
};
