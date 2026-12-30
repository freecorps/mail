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

  // With the lock on, the inbox is covered as soon as a scene stops being active, before iOS takes the picture the app
  // switcher shows. (The lock itself comes later, from JS, once the app is in the background.)
  private var covers: [UIWindow] = []
  private var coverObservers: [NSObjectProtocol] = []
  /** The app went to the background and its lock has not come up yet: the cover waits for it. */
  private var awaitingLock = false

  func setCover(_ on: Bool) {
    guard on else {
      coverObservers.forEach(NotificationCenter.default.removeObserver)
      coverObservers = []
      awaitingLock = false
      uncover()
      return
    }
    guard coverObservers.isEmpty else { return }
    let center = NotificationCenter.default
    coverObservers = [
      center.addObserver(forName: UIScene.willDeactivateNotification, object: nil, queue: .main) { [weak self] note in
        (note.object as? UIWindowScene).map { self?.cover($0) }
      },
      center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
        guard let self else { return }
        self.awaitingLock = self.windows.isEmpty && self.observers.isEmpty
        // A scene that was already inactive gets no other notice: the lock came off (Face ID) and the member left before
        // it was active again.
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes { self.cover(scene) }
      },
      center.addObserver(forName: UIScene.didActivateNotification, object: nil, queue: .main) { [weak self] note in
        guard let self, !self.awaitingLock, let scene = note.object as? UIWindowScene else { return }
        self.uncover(scene)
      },
    ]
  }

  private func cover(_ scene: UIWindowScene) {
    // The lock covers its scene already (the Face ID prompt also makes the app inactive).
    guard !(windows + covers).contains(where: { $0.windowScene === scene }) else { return }
    let icon = UIImageView(image: UIImage(systemName: "lock.fill", withConfiguration: UIImage.SymbolConfiguration(textStyle: .largeTitle)))
    icon.tintColor = .secondaryLabel
    icon.translatesAutoresizingMaskIntoConstraints = false
    let screen = UIViewController()
    screen.view.backgroundColor = .systemBackground
    screen.view.addSubview(icon)
    NSLayoutConstraint.activate([
      icon.centerXAnchor.constraint(equalTo: screen.view.centerXAnchor),
      icon.centerYAnchor.constraint(equalTo: screen.view.centerYAnchor),
    ])
    let window = UIWindow(windowScene: scene)
    window.windowLevel = UIWindow.Level(rawValue: UIWindow.Level.alert.rawValue + 2)
    window.rootViewController = screen
    window.isHidden = false // Not key: what is being typed keeps the keyboard when the member comes straight back.
    covers.append(window)
  }

  /** Takes the cover off one scene, or off all of them. */
  private func uncover(_ scene: UIWindowScene? = nil) {
    for window in covers where scene == nil || window.windowScene === scene {
      window.isHidden = true
      window.rootViewController = nil
    }
    covers.removeAll { $0.isHidden }
  }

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
    awaitingLock = false
    uncover()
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
