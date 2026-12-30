// The app lock's screen (src/components/native/lock-screen.ios.tsx), in a window of its own above everything the app
// shows. A React Native `Modal` cannot do it: iOS refuses to present it while a sheet is open (the composer stayed
// readable), and a screen presented while locked (a quick action, a link) dismissed it.
import ExpoModulesCore
import SwiftUI
import UIKit

struct LockOptions: Record {
  @Field var title = ""
  @Field var unlock = ""
  @Field var signOut = ""
  @Field var signOutConfirm = ""
  @Field var cancel = ""
  @Field var message: String?
  @Field var tint: UIColor?
}

final class LockModel: ObservableObject {
  @Published var options = LockOptions()
  var onUnlock: () -> Void = {}
  var onSignOut: () -> Void = {}
}

struct LockView: View {
  @ObservedObject var model: LockModel
  @State private var confirming = false

  var body: some View {
    let o = model.options
    let tint = o.tint.map { Color(uiColor: $0) } ?? .accentColor
    // Centered while it fits the screen, scrolling at the largest text sizes.
    GeometryReader { screen in
      ScrollView {
        VStack(spacing: 16) {
          Image(systemName: "lock.fill").font(.largeTitle).foregroundStyle(.secondary).accessibilityHidden(true)
          Text(o.title).font(.title2.bold()).multilineTextAlignment(.center).accessibilityAddTraits(.isHeader)
          if let message = o.message { Text(message).font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center) }
          Button(o.unlock) { model.onUnlock() }.buttonStyle(.borderedProminent).controlSize(.large)
          Button(o.signOut) { confirming = true }.controlSize(.large)
        }
        .padding(24)
        .frame(maxWidth: .infinity, minHeight: screen.size.height)
      }
    }
    .tint(tint)
    .background(Color(uiColor: .systemBackground).ignoresSafeArea())
    .alert(o.signOut, isPresented: $confirming) {
      Button(o.cancel, role: .cancel) {}
      Button(o.signOut, role: .destructive) { model.onSignOut() }
    } message: {
      Text(o.signOutConfirm)
    }
  }
}

/** Main thread only. One window per scene (iPad), also for a scene that connects while locked. */
final class LockWindows {
  static let shared = LockWindows()
  let model = LockModel()
  private var windows: [UIWindow] = []
  private var observers: [NSObjectProtocol] = []

  func show(_ options: LockOptions) {
    model.options = options
    if observers.isEmpty {
      let center = NotificationCenter.default
      observers = [
        center.addObserver(forName: UIScene.didActivateNotification, object: nil, queue: .main) { [weak self] _ in self?.cover() },
        // A screen that opens under the lock may focus a field: nothing is typed into what cannot be seen.
        center.addObserver(forName: UIResponder.keyboardWillShowNotification, object: nil, queue: .main) { [weak self] _ in self?.silenceOthers() },
      ]
    }
    cover()
    silenceOthers()
  }

  func hide() {
    observers.forEach(NotificationCenter.default.removeObserver)
    observers = []
    let scenes = windows.compactMap(\.windowScene)
    for scene in scenes { scene.windows.forEach { $0.accessibilityElementsHidden = false } }
    windows.forEach { $0.isHidden = true; $0.rootViewController = nil }
    windows = []
    for scene in scenes { scene.windows.first { !$0.isHidden && $0.windowLevel == .normal }?.makeKey() }
  }

  private func cover() {
    windows.removeAll { $0.windowScene == nil }
    for case let scene as UIWindowScene in UIApplication.shared.connectedScenes where !windows.contains(where: { $0.windowScene === scene }) {
      let window = UIWindow(windowScene: scene)
      // Above React Native's alerts too (`.alert + 1`): one left open would show, and act, over the lock.
      window.windowLevel = UIWindow.Level(rawValue: UIWindow.Level.alert.rawValue + 2)
      window.rootViewController = UIHostingController(rootView: LockView(model: model))
      window.accessibilityViewIsModal = true
      window.makeKeyAndVisible()
      windows.append(window)
    }
  }

  private func silenceOthers() {
    for window in windows {
      window.windowScene?.windows.filter { $0 !== window }.forEach {
        $0.endEditing(true)
        $0.accessibilityElementsHidden = true // VoiceOver: only the lock.
      }
      window.makeKey()
    }
  }
}
