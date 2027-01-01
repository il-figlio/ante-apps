import ExpoModulesCore
import UIKit

/// What the cover shows. The words come from JS, which decides when the app is locked.
struct AppCoverState: Record {
  @Field var visible = false
  /// The lock is there to take the cover down again, so it may go up without asking JS.
  @Field var armed = false
  /// The lock screen, rather than the plain privacy cover.
  @Field var locked = false
  @Field var title = ""
  @Field var note: String?
  @Field var action = ""
  @Field var background: UIColor = .black
  @Field var content: UIColor = .white
  @Field var muted: UIColor = .gray
}

/// The app lock and the privacy cover, in a window of their own.
///
/// A view or modal of the app's window is not enough: a native-stack modal opened by a link
/// dismisses a modal it does not own, a second one can't be presented over it, and a later one
/// lands on top of a plain view. A window above alert level is over all of them.
final class AppCover {
  static let shared = AppCover()
  private var window: UIWindow?
  private var keyboard: NSObjectProtocol?
  private var windows: NSObjectProtocol?
  private weak var screen: AppCoverController?
  private var last: AppCoverState?
  private var unlock: () -> Void = {}
  private var leaving: NSObjectProtocol?

  /// JS may hear that the app was left only once it is back, so the cover can't wait for it.
  func start() {
    guard leaving == nil else { return }
    // No queue: up before iOS takes the app switcher's picture.
    leaving = NotificationCenter.default.addObserver(
      forName: UIApplication.willResignActiveNotification, object: nil, queue: nil
    ) { [weak self] _ in self?.raise() }
  }

  private func raise() {
    // Already up: the lock screen stays as it is until JS says otherwise.
    guard window == nil, var state = last, state.armed else { return }
    state.visible = true
    state.locked = false
    present(state)
  }

  func set(_ state: AppCoverState, unlock: @escaping () -> Void) {
    dispatchPrecondition(condition: .onQueue(.main))
    last = state
    self.unlock = unlock
    guard state.visible else {
      // JS catching up on an earlier return, while the app is away again. It says so once more after it
      // has heard of the next return and read the time away.
      if state.armed, UIApplication.shared.applicationState != .active { return }
      return hide()
    }
    present(state)
  }

  private func present(_ state: AppCoverState) {
    if window == nil {
      guard let scene = Self.scene() else { return }
      let controller = AppCoverController()
      let next = UIWindow(windowScene: scene)
      // React Native shows an alert in a window of its own at `.alert + 1`; one raised later must not be on top.
      next.windowLevel = .alert + 2
      next.rootViewController = controller
      window = next
      screen = controller
      // A field focused behind the cover would raise its keyboard over it.
      keyboard = NotificationCenter.default.addObserver(
        forName: UIResponder.keyboardWillShowNotification, object: nil, queue: .main
      ) { [weak self] _ in self?.closeOthers() }
      // An alert raised behind it comes in a new window, which VoiceOver would read.
      windows = NotificationCenter.default.addObserver(
        forName: UIWindow.didBecomeVisibleNotification, object: nil, queue: .main
      ) { [weak self] _ in self?.closeOthers() }
    }
    screen?.show(state, unlock: unlock)
    // Shown but never key: an app alert raised meanwhile must wait under it, not on it.
    window?.isHidden = false
    closeOthers()
  }

  private func hide() {
    for observer in [keyboard, windows] {
      if let observer { NotificationCenter.default.removeObserver(observer) }
    }
    (keyboard, windows) = (nil, nil)
    others().forEach { $0.accessibilityElementsHidden = false }
    window?.isHidden = true
    window = nil
  }

  private func closeOthers() {
    for other in others() {
      other.endEditing(true)
      // VoiceOver would otherwise still read what is covered.
      other.accessibilityElementsHidden = true
    }
  }

  private func others() -> [UIWindow] {
    (window?.windowScene ?? Self.scene())?.windows.filter { $0 !== window } ?? []
  }

  private static func scene() -> UIWindowScene? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    return scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
  }
}

private final class AppCoverController: UIViewController {
  private let mark = UIImageView()
  private let heading = UILabel()
  private let note = UILabel()
  private let button = UIButton(type: .system)
  private var unlock: () -> Void = {}

  override func viewDidLoad() {
    super.viewDidLoad()
    view.accessibilityViewIsModal = true
    heading.font = .preferredFont(forTextStyle: .title3).bold()
    heading.accessibilityTraits = .header
    note.font = .preferredFont(forTextStyle: .subheadline)
    for label in [heading, note] {
      label.adjustsFontForContentSizeCategory = true
      label.numberOfLines = 0
      label.textAlignment = .center
    }
    button.addAction(UIAction { [weak self] _ in self?.unlock() }, for: .touchUpInside)
    mark.image = UIImage(systemName: "lock.fill")
    mark.contentMode = .scaleAspectFit
    mark.isAccessibilityElement = false
    let stack = UIStackView(arrangedSubviews: [mark, heading, note, button])
    stack.axis = .vertical
    stack.alignment = .center
    stack.spacing = 16
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    NSLayoutConstraint.activate([
      mark.heightAnchor.constraint(equalToConstant: 44),
      stack.centerYAnchor.constraint(equalTo: view.centerYAnchor),
      stack.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
    ])
  }

  func show(_ state: AppCoverState, unlock: @escaping () -> Void) {
    loadViewIfNeeded()
    self.unlock = unlock
    view.backgroundColor = state.background.withAlphaComponent(1)
    mark.tintColor = state.content
    heading.text = state.title
    heading.textColor = state.content
    note.text = state.note
    note.textColor = state.muted
    var look = UIButton.Configuration.filled()
    look.title = state.action
    look.cornerStyle = .capsule
    look.baseBackgroundColor = state.content
    look.baseForegroundColor = state.background
    look.contentInsets = .init(top: 15, leading: 36, bottom: 15, trailing: 36)
    button.configuration = look
    heading.isHidden = !state.locked
    note.isHidden = !state.locked || (state.note ?? "").isEmpty
    button.isHidden = !state.locked
  }
}

private extension UIFont {
  func bold() -> UIFont {
    fontDescriptor.withSymbolicTraits(.traitBold).map { UIFont(descriptor: $0, size: 0) } ?? self
  }
}
